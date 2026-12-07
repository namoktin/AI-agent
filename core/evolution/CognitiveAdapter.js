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

const { EPISTEMIC_STATES, MEMORY_PROVENANCE, tokenizeNormalized, jaccardAndCosineSimilarity } = require('./UnifiedMemorySystem');
const { detectInterSourceContradictions } = require('../harness/EvidenceQualityAssessor');

function inferFailureRootCauses({ errors = [], toolCalls = [], verificationReport = {}, outcome = {} } = {}) {
    const causes = new Set();
    const errStr = errors.map(e => String(e || '')).join(' | ');
    const failedCalls = (Array.isArray(toolCalls) ? toolCalls : []).filter(t => t && t.success === false);

    if (outcome.infraFailure || /\b(?:429|503|timeout|aborted|quota|rate.?limit)\b/i.test(errStr)) {
        causes.add('TRANSIENT_INFRA_TIMEOUT');
    }
    if (failedCalls.some(t => /^(?:RUN_CODE|PYTHON|CODE_INTERPRETER)$/i.test(t.name || t.tool || '')) || /SyntaxError|NameError|TypeError|KeyError|IndexError|Traceback/i.test(errStr)) {
        causes.add('CODE_RUNTIME_OR_SYNTAX_ERROR');
    }
    if (failedCalls.some(t => /^(?:READ_FILE|SEARCH_ARTIFACT|READ_URL|WEB_SEARCH)$/i.test(t.name || t.tool || '')) || /ENOENT|not found|404|403/i.test(errStr)) {
        causes.add('MISSING_OR_BLOCKED_SOURCE');
    }
    if (verificationReport.requiresEvidence && (!toolCalls || toolCalls.length === 0)) {
        causes.add('MISSING_TOOL_VERIFICATION');
    }
    if (outcome.taskCompleted && !verificationReport.evidenceVerified && verificationReport.requiresEvidence) {
        causes.add('FALSE_SUCCESS_UNGROUNDED');
    }
    if (Array.isArray(outcome.recoveryActions) && outcome.recoveryActions.length > 0 && verificationReport.evidenceVerified) {
        causes.add('RECOVERED_VIA_FALLBACK');
    }
    if (causes.size === 0 && (errors.length > 0 || !verificationReport.evidenceVerified)) {
        causes.add('INSUFFICIENT_VERIFICATION_EVIDENCE');
    }
    return Array.from(causes);
}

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
     * Phase 2A: Build full structured Episodic Reflection capturing plan, steps, tools, failures, causes & verified strategy.
     */
    buildEpisodicReflection({
        goal = '',
        features = {},
        selectedPlan = null,
        verificationReport = {},
        outcome = {},
        extractedLesson = ''
    } = {}) {
        const evidenceVerified = Boolean(verificationReport.evidenceVerified);
        const taskCompleted = Boolean(verificationReport.taskCompleted ?? outcome.taskCompleted);
        const toolCalls = Array.isArray(outcome.toolCalls) ? outcome.toolCalls : [];
        const errors = Array.isArray(outcome.errors) ? outcome.errors : [];
        const failureRootCauses = inferFailureRootCauses({ errors, toolCalls, verificationReport, outcome });

        const executedSteps = toolCalls.slice(0, 15).map((tc, idx) => ({
            step: idx + 1,
            tool: tc.name || tc.tool || 'UNKNOWN',
            success: tc.success !== false,
            error: tc.error ? String(tc.error).slice(0, 160) : null,
            latencyMs: Number(tc.latencyMs || 0)
        }));

        const failures = [
            ...errors.map(e => ({ source: 'execution', detail: String(e).slice(0, 180) })),
            ...executedSteps.filter(s => !s.success).map(s => ({ source: s.tool, detail: s.error || 'tool_failed' }))
        ];

        const verifiedSuccess = Boolean(evidenceVerified && taskCompleted && !outcome.falseSuccessDetected && errors.length === 0);
        const successfulStrategy = verifiedSuccess
            ? {
                strategyName: outcome.strategyUsed || selectedPlan?.selectedStrategy || 'adaptive_verified',
                toolsSequence: executedSteps.filter(s => s.success).map(s => s.tool),
                evidenceScore: Number(verificationReport.evidenceScore || 0)
            }
            : null;

        return {
            initialGoal: String(goal || '').slice(0, 400),
            selectedPlan: selectedPlan || {
                strategy: outcome.strategyUsed || 'adaptive',
                recommendedTools: features.suggestedTools || [],
                structuralSchema: features.structuralSchema || features.modality || 'general'
            },
            executedSteps,
            toolsUsed: Array.from(new Set(toolCalls.map(t => t.name || t.tool).filter(Boolean))),
            failures,
            failureRootCauses,
            successfulStrategy,
            verifiedOutcome: {
                taskCompleted,
                outputValidated: Boolean(verificationReport.outputValidated),
                evidenceVerified,
                evidenceScore: Number(verificationReport.evidenceScore || 0),
                verificationStatus: verificationReport.verificationStatus || (evidenceVerified ? 'VERIFIED' : 'UNVERIFIED')
            },
            reusableLesson: String(extractedLesson || '').slice(0, 600)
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
        selectedPlan = null,
        prediction = null,
        verificationReport = {},
        outcome = {},
        extractedClaim = null,
        extractedLesson = '',
        abstractRule = null,
        workflowSteps = [],
        pipelineProof = null,
        learnedInRunId = null
    } = {}) {
        const surprise = this.evaluateSurprise({ prediction, verificationReport, outcome });
        const evidenceVerified = Boolean(verificationReport.evidenceVerified);
        const taskCompleted = Boolean(verificationReport.taskCompleted ?? outcome.taskCompleted);
        const episodeReflection = this.buildEpisodicReflection({
            goal,
            features,
            selectedPlan,
            verificationReport,
            outcome: { ...outcome, falseSuccessDetected: surprise.falseSuccessDetected },
            extractedLesson
        });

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

        // 2. Record new Episode with honest epistemic tag, provenance, reflection & prediction error
        // STRICT RULE: Never mark a failing or false-success execution as verified positive knowledge!
        const finalVerified = Boolean(epistemicState === EPISTEMIC_STATES.VERIFIED && !surprise.falseSuccessDetected && episodeReflection.failures.length === 0);
        const recordedEpisode = this.memory.recordEpisode({
            taskId,
            goal,
            domain: features.domain || 'general',
            modality: features.modality || 'general',
            structuralSchema: features.structuralSchema || features.modality || 'general',
            features,
            provenance: finalVerified ? MEMORY_PROVENANCE.SELF_LEARNED : MEMORY_PROVENANCE.UNVERIFIED_INFERENCE,
            pipelineProof: pipelineProof || this.memory.issuePipelineProof?.(taskId) || null,
            learnedInRunId: learnedInRunId || null,
            strategyUsed: outcome.strategyUsed || 'adaptive',
            modelUsed: outcome.modelUsed || null,
            executionTrace: episodeReflection.executedSteps,
            actions: episodeReflection.executedSteps,
            toolsUsed: outcome.toolsUsed || episodeReflection.toolsUsed || [],
            predictions: prediction || null,
            actualResults: {
                taskCompleted,
                outputValidated: Boolean(verificationReport.outputValidated),
                evidenceVerified: finalVerified,
                evidenceScore: Number(verificationReport.evidenceScore || 0)
            },
            evidenceReferences: Array.isArray(verificationReport.evidenceSources) ? verificationReport.evidenceSources : [],
            verificationStatus: verificationReport.verificationStatus || (finalVerified ? 'VERIFIED' : 'UNVERIFIED'),
            falseSuccessDetected: Boolean(surprise.falseSuccessDetected),
            errors: outcome.errors || [],
            failureRootCauses: episodeReflection.failureRootCauses,
            recoveryActions: outcome.recoveryActions || [],
            episodeReflection,
            workflowSteps: Array.isArray(workflowSteps) ? workflowSteps : [],
            abstractRule: finalVerified ? (abstractRule || null) : null,
            outcome: {
                taskCompleted,
                outputValidated: Boolean(verificationReport.outputValidated),
                evidenceVerified: finalVerified,
                falseSuccessDetected: Boolean(surprise.falseSuccessDetected),
                success: Boolean(taskCompleted && finalVerified),
                evidenceScore: Number(verificationReport.evidenceScore || 0),
                latencyMs: Number(outcome.latencyMs || 0),
                totalTokens: Number(outcome.totalTokens || 0),
                modelUsed: outcome.modelUsed || null
            },
            lesson: extractedLesson,
            epistemicState: finalVerified ? EPISTEMIC_STATES.VERIFIED : epistemicState,
            predictionError: surprise.predictionError,
            importanceScore: surprise.importanceScore,
            confidence: finalVerified ? Math.max(0.74, Number(verificationReport.evidenceScore || 0.8)) : 0.30
        });

        // 3. Semantic Knowledge Adaptation & Contradiction Reconciliation
        let semanticUpdate = null;
        if (extractedClaim && extractedClaim.statement) {
            semanticUpdate = this.memory.upsertSemanticKnowledge({
                concept: extractedClaim.concept || features.domain || 'general',
                statement: extractedClaim.statement,
                domain: features.domain || 'general',
                epistemicState: evidenceVerified ? EPISTEMIC_STATES.VERIFIED : epistemicState,
                provenance: evidenceVerified ? 'SELF_LEARNED' : 'UNVERIFIED_INFERENCE',
                pipelineProof: pipelineProof || this.memory.issuePipelineProof?.(taskId) || null,
                taskId,
                confidence: evidenceVerified ? Number(verificationReport.evidenceScore || 0.85) : 0.35,
                sources: extractedClaim.sources || verificationReport.evidenceSources || [],
                origin: `episode:${recordedEpisode.episodeId}`
            });
        }

        // 4. Consolidation & Pruning sweep if Semantic Memory holds resolved contradictions
        const consolidation = this.consolidateMemories();

        return {
            surprise,
            epistemicState: finalVerified ? EPISTEMIC_STATES.VERIFIED : epistemicState,
            learningRate: Math.round(learningRate * 1000) / 1000,
            reinforcedCount,
            decayedCount,
            episodeId: recordedEpisode.episodeId,
            episode: recordedEpisode,
            episodeReflection,
            semanticUpdate,
            consolidation
        };
    }

    /**
     * Periodic / Post-cycle consolidation across BOTH Semantic and Episodic memory:
     * detects contradictions, consolidates repeated verified patterns, decays obsolete claims,
     * and quarantines repeatedly contradicted or failed records.
     */
    consolidateMemories() {
        const entries = this.memory._readSemantic();
        const episodes = this.memory._readEpisodes();
        if (entries.length === 0 && episodes.length === 0) {
            return { scanned: 0, flaggedContradictions: 0, decayed: 0, consolidatedEpisodes: 0, quarantinedEpisodes: 0 };
        }

        let flaggedContradictions = 0;
        let decayed = 0;
        let consolidatedEpisodes = 0;
        let quarantinedEpisodes = 0;
        const now = Date.now();

        for (let i = 0; i < entries.length; i++) {
            const a = entries[i];
            if (a.quarantined) continue;

            // Calibrate trustScore separately from retrievalCount
            const baseConf = Number(a.confidence || 0.5);
            a.calibratedTrust = Math.round((baseConf * (a.decayWeight ?? 1.0) * (a.verified ? 1.0 : 0.6)) * 1000) / 1000;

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

        // Episodic Consolidation, Reuse Quarantine & Duplicate Merging
        for (let i = 0; i < episodes.length; i++) {
            const ep = episodes[i];
            if (ep.quarantined) continue;
            if ((ep.reuseCount || 0) >= 2 && (ep.reuseSuccesses / Math.max(1, ep.reuseCount)) < 0.35) {
                ep.quarantined = true;
                ep.decayWeight = Math.min(ep.decayWeight || 1, 0.25);
                quarantinedEpisodes++;
                continue;
            }
            // Calibrate Laplace confidence over verified reuse outcomes (NOT retrievalCount!)
            if (ep.reuseCount > 0) {
                const bayes = ((ep.reuseSuccesses || 0) + (ep.verified ? 1.5 : 0.5)) / (ep.reuseCount + 2);
                ep.calibratedTrust = Math.round(bayes * (ep.decayWeight ?? 1) * 1000) / 1000;
            } else {
                ep.calibratedTrust = Math.round((ep.confidence || 0.4) * (ep.decayWeight ?? 1) * 1000) / 1000;
            }
        }

        // Merge highly similar verified episodes in same domain/schema when count > 6 to prevent bloat
        const verifiedEps = episodes.filter(e => e.verified && !e.quarantined && !e.consolidatedInto);
        if (verifiedEps.length > 4) {
            for (let i = 0; i < verifiedEps.length - 1; i++) {
                const keep = verifiedEps[i];
                for (let j = i + 1; j < verifiedEps.length; j++) {
                    const dup = verifiedEps[j];
                    if (dup.consolidatedInto || dup.domain !== keep.domain) continue;
                    const sim = jaccardAndCosineSimilarity(
                        keep.tokens || tokenizeNormalized(keep.goal),
                        dup.tokens || tokenizeNormalized(dup.goal)
                    );
                    if (sim >= 0.85 && keep.strategyUsed === dup.strategyUsed) {
                        dup.consolidatedInto = keep.episodeId;
                        dup.decayWeight = Math.min(dup.decayWeight || 1, 0.45);
                        keep.importanceScore = Math.min(1.0, Math.round(((keep.importanceScore || 0.7) + 0.08) * 1000) / 1000);
                        keep.confidence = Math.min(0.99, Math.round(((keep.confidence || 0.8) + 0.03) * 1000) / 1000);
                        consolidatedEpisodes++;
                    }
                }
            }
        }

        if (flaggedContradictions > 0 || decayed > 0 || entries.length > 0) {
            this.memory._writeSemantic(entries);
        }
        if (episodes.length > 0 && (consolidatedEpisodes > 0 || quarantinedEpisodes > 0 || episodes.some(e => e.calibratedTrust !== undefined))) {
            this.memory._writeEpisodes(episodes);
        }

        return {
            scanned: entries.length + episodes.length,
            flaggedContradictions,
            decayed,
            consolidatedEpisodes,
            quarantinedEpisodes
        };
    }
}

module.exports = { CognitiveAdapter };
