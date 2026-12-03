/**
 * core/evolution/CognitiveAdapter.js
 * NCL-Inspired Novel Cognitive Learning & Memory Adaptation Engine:
 *  - Pre-execution Expectation/Prediction Generation
 *  - Post-execution Prediction Error (Surprise) Computation
 *  - Importance Scoring (Surprise x Verification x Recovery x Transferability)
 *  - Confidence Calibration & Reinforcement on Real Reuse Outcomes
 *  - Decay of Stale/Unverified/Failing Memories + Quarantine of Proven-Bad Claims
 *  - Strict Epistemic Guard blocking unverified single-trial hallucinations from long-term promotion
 */

'use strict';

const { EPISTEMIC_STATES } = require('./UnifiedMemorySystem');
const { detectInterSourceContradictions } = require('../harness/EvidenceQualityAssessor');

class CognitiveAdapter {
    /**
     * @param {import('./UnifiedMemorySystem').UnifiedMemorySystem} memorySystem
     * @param {object} [options]
     */
    constructor(memorySystem, options = {}) {
        if (!memorySystem) throw new Error('CognitiveAdapter requires UnifiedMemorySystem');
        this.memory = memorySystem;
        this.baseLearningRate = Number(options.baseLearningRate || 0.18);
        this.surpriseThreshold = Number(options.surpriseThreshold || 0.35);
    }

    /**
     * Form an explicit expectation before execution so post-execution prediction error is measurable.
     */
    predictOutcome({ features = {}, strategy = null, retrievedContext = {} } = {}) {
        const episodes = Array.isArray(retrievedContext.episodes) ? retrievedContext.episodes : [];
        const proc = Array.isArray(retrievedContext.proceduralStrategies) ? retrievedContext.proceduralStrategies[0] : null;

        let expectedSuccessProb = 0.65;
        if (proc && proc.runs >= 2) {
            expectedSuccessProb = Math.max(0.2, Math.min(0.95, 0.3 + proc.wilsonScore * 0.65));
        } else if (episodes.length > 0) {
            const verifiedWins = episodes.filter(e => e.outcome?.success && e.verified).length;
            expectedSuccessProb = Math.max(0.25, Math.min(0.92, 0.4 + (verifiedWins / episodes.length) * 0.5));
        } else if (features.reasoningDepth >= 3) {
            expectedSuccessProb = 0.52;
        }

        const expectedTools = Array.isArray(proc?.recommendedTools) && proc.recommendedTools.length > 0
            ? proc.recommendedTools
            : (Array.isArray(features.suggestedTools) ? features.suggestedTools : []);

        const expectedLatencyMs = proc?.avgLatencyMs > 0 ? proc.avgLatencyMs : (features.reasoningDepth >= 3 ? 25000 : 12000);

        return {
            timestamp: new Date().toISOString(),
            expectedSuccessProb: Math.round(expectedSuccessProb * 1000) / 1000,
            expectedTools,
            expectedLatencyMs,
            matchedEpisodeIds: episodes.map(e => e.episodeId),
            matchedStrategyId: strategy?.strategyId || proc?.strategyId || null
        };
    }

    /**
     * Compare predicted vs actual verified outcome to compute prediction error, surprise, and importance.
     */
    evaluateSurprise({ prediction = null, verificationReport = {}, outcome = {} } = {}) {
        const predProb = Number(prediction?.expectedSuccessProb ?? 0.6);
        const actualVerifiedSuccess = (verificationReport.evidenceVerified === true && outcome.taskCompleted !== false)
            ? 1.0
            : (outcome.taskCompleted && !verificationReport.evidenceVerified ? 0.25 : 0.0);

        const predictionError = Math.round(Math.abs(predProb - actualVerifiedSuccess) * 1000) / 1000;
        const recoverySucceeded = Array.isArray(outcome.recoveryActions) && outcome.recoveryActions.length > 0 && actualVerifiedSuccess >= 0.9;
        const falseSuccessDetected = Boolean(outcome.taskCompleted && !verificationReport.evidenceVerified && verificationReport.requiresEvidence);

        let importanceScore = 0.35 + predictionError * 0.4;
        if (verificationReport.evidenceVerified) importanceScore += 0.15;
        if (recoverySucceeded) importanceScore += 0.20;
        if (falseSuccessDetected) importanceScore += 0.20; // high value negative warning!
        if (outcome.infraFailure) importanceScore *= 0.45; // infra 429s shouldn't outweigh cognitive signals
        importanceScore = Math.round(Math.max(0.05, Math.min(1.0, importanceScore)) * 1000) / 1000;

        return {
            expectedSuccessProb: predProb,
            actualScore: actualVerifiedSuccess,
            predictionError,
            highSurprise: predictionError >= this.surpriseThreshold || recoverySucceeded || falseSuccessDetected,
            falseSuccessDetected,
            recoverySucceeded,
            importanceScore
        };
    }

    /**
     * Adapt memory weights, epistemic states, and contradictions after a task execution cycle.
     * NEVER allows unverified inferences or infra errors to become VERIFIED semantic truths.
     */
    adaptAfterExecution({
        taskId,
        goal,
        features = {},
        prediction = null,
        verificationReport = {},
        outcome = {},
        extractedClaim = null,
        extractedLesson = ''
    } = {}) {
        const surprise = this.evaluateSurprise({ prediction, verificationReport, outcome });
        const evidenceVerified = Boolean(verificationReport.evidenceVerified);
        const taskCompleted = Boolean(verificationReport.taskCompleted ?? outcome.taskCompleted);

        // Determine honest epistemic tier (C requirement: distinguish Observed / Inferred / Hypothesis / Verified)
        let epistemicState = EPISTEMIC_STATES.HYPOTHESIS;
        if (evidenceVerified && taskCompleted && !surprise.falseSuccessDetected) {
            epistemicState = EPISTEMIC_STATES.VERIFIED;
        } else if (Array.isArray(outcome.toolCalls) && outcome.toolCalls.length > 0 && taskCompleted) {
            epistemicState = EPISTEMIC_STATES.OBSERVED;
        } else if (taskCompleted) {
            epistemicState = EPISTEMIC_STATES.INFERRED;
        }

        // Dynamic learning rate modulated by verification strength & surprise (Meta-Learning C/E bridge)
        const learningRate = evidenceVerified
            ? this.baseLearningRate * (1 + surprise.predictionError * 0.6)
            : this.baseLearningRate * 0.35;

        // 1. Update matched prior episodes' confidence & reuse outcomes
        const episodes = this.memory._readEpisodes();
        const usedIds = new Set(prediction?.matchedEpisodeIds || []);
        let reinforcedCount = 0;
        let decayedCount = 0;

        for (const ep of episodes) {
            if (usedIds.has(ep.episodeId)) {
                ep.reuseCount = (ep.reuseCount || 0) + 1;
                ep.lastUsedAt = new Date().toISOString();
                if (evidenceVerified && taskCompleted) {
                    ep.reuseSuccesses = (ep.reuseSuccesses || 0) + 1;
                    ep.confidence = Math.min(0.99, Math.round((ep.confidence + learningRate * (1 - ep.confidence)) * 1000) / 1000);
                    ep.decayWeight = Math.min(1.0, (ep.decayWeight || 1) + 0.08);
                    reinforcedCount++;
                } else if (!outcome.infraFailure) {
                    ep.confidence = Math.max(0.05, Math.round((ep.confidence - this.baseLearningRate * 0.7) * 1000) / 1000);
                    ep.decayWeight = Math.max(0.2, Math.round(((ep.decayWeight || 1) * 0.8) * 1000) / 1000);
                    if (ep.reuseCount >= 3 && (ep.reuseSuccesses / ep.reuseCount) < 0.25) {
                        ep.quarantined = true;
                    }
                    decayedCount++;
                }
            } else {
                // Gentle age/relevance decay for stale unverified hypotheses
                const ageDays = ep.timestamp ? (Date.now() - Date.parse(ep.timestamp)) / 86400000 : 0;
                if (!ep.verified && ageDays > 14) {
                    ep.decayWeight = Math.max(0.25, Math.round(((ep.decayWeight || 1) * 0.96) * 1000) / 1000);
                }
            }
        }
        if (episodes.length > 0) this.memory._writeEpisodes(episodes);

        // 2. Record new Episode with honest epistemic tag & prediction error
        const recordedEpisode = this.memory.recordEpisode({
            taskId,
            goal,
            domain: features.domain || 'general',
            modality: features.modality || 'general',
            features,
            strategyUsed: outcome.strategyUsed || 'adaptive',
            actions: outcome.actions || [],
            toolsUsed: outcome.toolsUsed || [],
            errors: outcome.errors || [],
            recoveryActions: outcome.recoveryActions || [],
            outcome: {
                taskCompleted,
                outputValidated: Boolean(verificationReport.outputValidated),
                evidenceVerified,
                success: Boolean(taskCompleted && evidenceVerified),
                evidenceScore: Number(verificationReport.evidenceScore || 0),
                latencyMs: Number(outcome.latencyMs || 0),
                totalTokens: Number(outcome.totalTokens || 0)
            },
            lesson: extractedLesson,
            epistemicState,
            predictionError: surprise.predictionError,
            importanceScore: surprise.importanceScore,
            confidence: evidenceVerified ? Math.max(0.75, verificationReport.evidenceScore || 0.8) : 0.35
        });

        // 3. Semantic Knowledge Adaptation & Contradiction Reconciliation
        let semanticUpdate = null;
        if (extractedClaim && extractedClaim.statement) {
            semanticUpdate = this.memory.upsertSemanticKnowledge({
                concept: extractedClaim.concept || features.domain || 'general',
                statement: extractedClaim.statement,
                domain: features.domain || 'general',
                epistemicState: evidenceVerified ? EPISTEMIC_STATES.VERIFIED : epistemicState,
                confidence: evidenceVerified ? Number(verificationReport.evidenceScore || 0.85) : 0.35,
                sources: extractedClaim.sources || verificationReport.evidenceSources || [],
                origin: `episode:${recordedEpisode.episodeId}`
            });
        }

        // 4. Consolidation & Pruning sweep if Semantic Memory holds resolved contradictions
        const consolidation = this.consolidateMemories();

        return {
            surprise,
            epistemicState,
            learningRate: Math.round(learningRate * 1000) / 1000,
            reinforcedCount,
            decayedCount,
            episodeId: recordedEpisode.episodeId,
            semanticUpdate,
            consolidation
        };
    }

    /**
     * Periodic / Post-cycle consolidation: detects inter-memory contradictions, decays obsolete claims,
     * and quarantines repeatedly contradicted or failed records.
     */
    consolidateMemories() {
        const entries = this.memory._readSemantic();
        if (entries.length === 0) return { scanned: 0, flaggedContradictions: 0, decayed: 0 };

        let flaggedContradictions = 0;
        let decayed = 0;
        const now = Date.now();

        for (let i = 0; i < entries.length; i++) {
            const a = entries[i];
            if (a.quarantined) continue;

            // TTL decay check
            const updatedAt = a.updatedAt ? Date.parse(a.updatedAt) : now;
            const ageDays = Math.max(0, (now - updatedAt) / 86400000);
            if (!a.verified && ageDays > Math.min(30, a.ttlDays || 30)) {
                a.decayWeight = Math.max(0.2, Math.round(((a.decayWeight || 1) * 0.85) * 1000) / 1000);
                decayed++;
            }

            // Pairwise contradiction check against recent verified entries
            if (i >= Math.max(0, entries.length - 25)) {
                for (let j = Math.max(0, entries.length - 40); j < entries.length; j++) {
                    if (i === j) continue;
                    const b = entries[j];
                    if (b.quarantined || b.domain !== a.domain) continue;
                    const conflicts = detectInterSourceContradictions([
                        { source: a.id, text: a.statement },
                        { source: b.id, text: b.statement }
                    ]);
                    if (conflicts.length > 0 && !(a.contradictoryTo || []).includes(b.id)) {
                        a.contradictoryTo = Array.from(new Set([...(a.contradictoryTo || []), b.id]));
                        b.contradictoryTo = Array.from(new Set([...(b.contradictoryTo || []), a.id]));
                        flaggedContradictions++;
                        if (b.verified && !a.verified) {
                            a.quarantined = true;
                            a.supersededBy = b.id;
                        }
                    }
                }
            }
        }

        if (flaggedContradictions > 0 || decayed > 0) {
            this.memory._writeSemantic(entries);
        }

        return { scanned: entries.length, flaggedContradictions, decayed };
    }
}

module.exports = { CognitiveAdapter };
