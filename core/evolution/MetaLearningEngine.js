/**
 * core/evolution/MetaLearningEngine.js
 * Level 6 -> Level 7 Meta-Learning ("Learning to Learn") & Cross-Task Transfer Engine:
 *  - Multi-dimensional non-hardcoded Task Feature Extractor
 *  - Strategy Comparator & Selector across (fast, adaptive, adaptive_verified, graph_dag, consensus_judge)
 *  - Negative-Applicability & Stale-Experience Detector (knows when NOT to reuse an old strategy)
 *  - Principle Abstraction Engine: learns abstract transferable schemas from BOTH successes & failures
 *  - Cross-Task Transfer Retrieval for unseen task domains / novel phrasings (never equates answer replay with generalization)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { AdaptivePlanner } = require('../../agents/AdaptivePlanner');
const { EvidenceQualityAssessor } = require('../harness/EvidenceQualityAssessor');
const { atomicWriteJson, readJsonSafe } = require('../harness/HarnessLifecycle');
const { tokenizeNormalized, jaccardAndCosineSimilarity, EPISTEMIC_STATES } = require('./UnifiedMemorySystem');

const STRATEGY_CATALOG = Object.freeze({
    fast_direct: { executionMode: 'fast', enableConsensus: false, verifyEvidence: false, estimatedCostTier: 1 },
    adaptive_standard: { executionMode: 'adaptive', enableConsensus: false, verifyEvidence: true, estimatedCostTier: 2 },
    adaptive_verified: { executionMode: 'adaptive', enableConsensus: false, verifyEvidence: true, requireVerification: true, estimatedCostTier: 3 },
    graph_parallel_dag: { executionMode: 'graph', enableConsensus: false, verifyEvidence: true, useGraph: true, estimatedCostTier: 4 },
    consensus_judge: { executionMode: 'adaptive', enableConsensus: true, verifyEvidence: true, estimatedCostTier: 5 }
});

class MetaLearningEngine {
    /**
     * @param {import('./UnifiedMemorySystem').UnifiedMemorySystem} memorySystem
     * @param {object} [options]
     */
    constructor(memorySystem, options = {}) {
        if (!memorySystem) throw new Error('MetaLearningEngine requires UnifiedMemorySystem');
        this.memory = memorySystem;
        this.principlesPath = path.join(this.memory.evolutionDir, 'transfer_principles.json');
        this.metaStatsPath = path.join(this.memory.evolutionDir, 'meta_learning_stats.json');
    }

    /**
     * Extract domain-independent structural & cognitive features from any task request.
     */
    extractTaskFeatures(taskText = '', context = {}) {
        const text = String(taskText || '').trim();
        const low = text.toLowerCase();
        const complexity = AdaptivePlanner.analyzeTaskComplexity(text, context);
        const modality = EvidenceQualityAssessor.classifyTaskModality({
            prompt: text,
            domain: context.domain || 'general',
            requireEvidence: context.requireEvidence,
            requiredGrounding: context.requiredGrounding,
            requiresCodeBlock: /\b(?:implement\s+(?:a|an|the)?\s*(?:function|class|algorithm)|source\s*code|code\s*block|binary\s+search|lru\s+cache|debug|fix\s+(?:the\s+)?(?:off-by-one|bug)|unit\s+test(?:s)?)\b/i.test(low),
            requireArtifactOnDisk: Boolean(context.requireArtifactOnDisk || /\b(?:save\s+to|write\s+file|tạo\s+file|xuất\s+file)\b/i.test(low))
        });

        const domain = String(context.domain || (
            modality === 'coding' ? 'coding'
                : (modality === 'file_creation' ? 'file_creation'
                    : (modality === 'web_research' || modality === 'external_citation' ? 'research'
                        : (complexity.category === 'iterative_aggregate' ? 'data_analysis' : 'general')))
        )).toLowerCase();

        const quantitativeNeed = /\b(?:calculate|compute|mean|median|percent|percentage|ratio|sum|total|variance|deviation|equation|solve|probability|tính|xác\s+suất)\b|\d+\s*[\+\-\*\/]\s*\d+/i.test(low);
        const externalLookupNeed = Boolean(complexity.requiresWebSearch || /\b(?:http|url|doi|arxiv|pubmed|wikipedia|latest|current|search|lookup|verify\s+source|tra\s+cứu)\b/i.test(low));
        const multiHopNeed = Boolean(!complexity.isAtomic || /\b(?:then|afterward|and\s+then|compare|cross[- ]?check|multi[- ]?step|pipeline|first.*then|sau\s+đó|đối\s+chiếu)\b/i.test(low));
        const fileArtifactNeed = Boolean(context.attachment || /\.(?:pdf|xlsx|xls|csv|json|zip|mp3|wav|png|jpg)\b|\b(?:create\s+file|write\s+report|artifact|tệp)\b/i.test(low));
        const highStakesConstraint = /\b(?:exact|strict|verbatim|without\s+abbreviations|decimal\s+places|verify|evidence|proof|citation|chứng\s+cứ)\b/i.test(low);

        let reasoningDepth = 1;
        if (multiHopNeed) reasoningDepth++;
        if (quantitativeNeed && externalLookupNeed) reasoningDepth++;
        if (highStakesConstraint || complexity.category === 'iterative_aggregate' || context.level >= 2) reasoningDepth++;
        reasoningDepth = Math.min(4, reasoningDepth);

        const suggestedTools = [];
        if (externalLookupNeed) suggestedTools.push('WEB_SEARCH', 'READ_URL');
        if (quantitativeNeed || modality === 'coding') suggestedTools.push('RUN_CODE');
        if (fileArtifactNeed) suggestedTools.push('INSPECT_DOCUMENT', 'WRITE_FILE');

        const capabilityProfile = [
            `mod:${modality}`,
            `depth:${reasoningDepth}`,
            quantitativeNeed ? 'quant:1' : 'quant:0',
            externalLookupNeed ? 'web:1' : 'web:0',
            multiHopNeed ? 'multihop:1' : 'multihop:0',
            fileArtifactNeed ? 'file:1' : 'file:0'
        ].join('|');

        return {
            domain,
            modality,
            category: complexity.category,
            reasoningDepth,
            quantitativeNeed,
            externalLookupNeed,
            multiHopNeed,
            fileArtifactNeed,
            highStakesConstraint,
            requiresEvidence: Boolean(externalLookupNeed || quantitativeNeed || highStakesConstraint || fileArtifactNeed || context.requireEvidence),
            toolBudget: complexity.toolBudget,
            timeoutMs: complexity.timeoutMs,
            suggestedTools: Array.from(new Set(suggestedTools)),
            signatureKey: capabilityProfile,
            tokens: tokenizeNormalized(`${text} ${domain} ${modality} ${suggestedTools.join(' ')}`)
        };
    }

    _readPrinciples() {
        const d = readJsonSafe(this.principlesPath, { principles: [] });
        return Array.isArray(d.principles) ? d.principles : [];
    }

    _writePrinciples(principles) {
        atomicWriteJson(this.principlesPath, {
            updatedAt: new Date().toISOString(),
            count: principles.length,
            principles: principles.slice(-200)
        });
    }

    /**
     * Detect when a historical strategy/experience should NOT be applied (negative applicability / mismatch / stale fail rate).
     */
    assessApplicability(candidateItem, features = {}) {
        const warnings = [];
        if (!candidateItem) return { applicable: false, warnings: ['empty_candidate'] };
        if (candidateItem.quarantined) return { applicable: false, warnings: ['quarantined_memory'] };

        // Check explicit negative conditions
        for (const rule of (candidateItem.avoidWhen || [])) {
            if (rule === 'requires_evidence_when_fast' && features.requiresEvidence) {
                warnings.push('negative_guard:task_requires_evidence_skip_fast');
            } else if (rule === 'no_tools_available' && features.externalLookupNeed) {
                warnings.push('negative_guard:external_lookup_needed');
            } else if (features.modality && String(rule).includes(`not_${features.modality}`)) {
                warnings.push(`negative_guard:excluded_for_${features.modality}`);
            }
        }

        // Check reuse failure degradation
        if ((candidateItem.reuseCount || 0) >= 2 && (candidateItem.reuseSuccesses / Math.max(1, candidateItem.reuseCount)) < 0.35) {
            warnings.push('low_historical_reuse_success');
        }
        if (candidateItem.runs >= 3 && candidateItem.wilsonScore < 0.3) {
            warnings.push('low_wilson_confidence');
        }
        // Check modality / constraint mismatch (e.g., fast-mode trivia habit applied to deep multi-hop quantitative work)
        if (candidateItem.strategyUsed === 'fast_direct' && (features.requiresEvidence || features.reasoningDepth >= 2)) {
            warnings.push('mismatch:fast_strategy_unfit_for_evidence_or_multihop');
        }

        return {
            applicable: warnings.length === 0,
            warnings
        };
    }

    /**
     * Retrieve generalized cross-task principles matching task features/modality even across unseen domains!
     */
    retrieveTransferablePrinciples(taskText, features = {}, limit = 4) {
        const principles = this._readPrinciples().filter(p => !p.quarantined);
        if (principles.length === 0) return [];

        const qTokens = features.tokens || tokenizeNormalized(taskText);
        const scored = principles.map(p => {
            const featureOverlap = [
                p.modality === features.modality ? 0.30 : 0,
                p.quantitativeNeed === features.quantitativeNeed && features.quantitativeNeed ? 0.20 : 0,
                p.externalLookupNeed === features.externalLookupNeed && features.externalLookupNeed ? 0.20 : 0,
                p.multiHopNeed === features.multiHopNeed && features.multiHopNeed ? 0.15 : 0,
                p.reasoningDepth === features.reasoningDepth ? 0.10 : 0
            ].reduce((a, b) => a + b, 0);

            const lexicalSim = jaccardAndCosineSimilarity(qTokens, p.tokens || tokenizeNormalized(`${p.condition} ${p.actionPrinciple} ${p.failureAvoidance}`));
            const crossDomainBonus = p.domain !== features.domain && featureOverlap >= 0.45 ? 0.12 : 0;
            const conf = p.verified ? (p.confidence || 0.8) : 0.45;
            const total = (featureOverlap * 0.55 + lexicalSim * 0.35 + crossDomainBonus) * conf;
            return { ...p, transferScore: Math.round(total * 1000) / 1000 };
        }).filter(p => p.transferScore >= 0.20)
            .sort((a, b) => b.transferScore - a.transferScore);

        return scored.slice(0, limit);
    }

    /**
     * Select best execution strategy & tool/verification profile using Meta-Learning + Memory + Tool Health.
     */
    selectStrategy(taskText = '', context = {}, retrievedContext = null) {
        const features = this.extractTaskFeatures(taskText, context);
        const memCtx = retrievedContext || this.memory.retrieveContextForTask(taskText, { domain: features.domain, limit: 5 });
        const transferPrinciples = this.retrieveTransferablePrinciples(taskText, features, 4);

        const candidateScores = {};
        for (const [name, meta] of Object.entries(STRATEGY_CATALOG)) {
            let score = 0.5;
            if (name === 'fast_direct') {
                score = (!features.requiresEvidence && features.reasoningDepth === 1 && !features.multiHopNeed) ? 0.85 : 0.12;
            } else if (name === 'adaptive_standard') {
                score = features.reasoningDepth <= 2 ? 0.78 : 0.58;
            } else if (name === 'adaptive_verified') {
                score = (features.requiresEvidence || features.reasoningDepth >= 2) ? 0.88 : 0.55;
            } else if (name === 'graph_parallel_dag') {
                score = (features.multiHopNeed && features.reasoningDepth >= 3 && context.useGraph !== false) ? 0.84 : 0.42;
            } else if (name === 'consensus_judge') {
                score = (features.highStakesConstraint && features.reasoningDepth >= 3 && context.enableConsensus === true) ? 0.90 : 0.35;
            }

            // Adjust by empirical procedural history & negative guards
            const matchingProcs = (memCtx.proceduralStrategies || []).filter(p => p.name === name || (p.recommendedStrategy === name));
            for (const proc of matchingProcs) {
                const app = this.assessApplicability(proc, features);
                if (app.applicable && proc.verified) {
                    score += (proc.wilsonScore - 0.5) * 0.35;
                } else if (!app.applicable) {
                    score -= 0.35;
                }
            }

            // Adjust if Tool Memory shows any suggested tool is degraded -> encourage verification / alternate strategy
            for (const toolName of features.suggestedTools) {
                const prof = memCtx.toolProfiles?.[toolName];
                if (prof && prof.successRate < 0.65 && name === 'adaptive_verified') {
                    score += 0.08;
                }
            }

            // Cost regularization (avoid Consensus / Graph bloat on cheap tasks)
            score -= (meta.estimatedCostTier - 2) * (features.reasoningDepth <= 1 ? 0.08 : 0.01);

            candidateScores[name] = {
                strategyName: name,
                ...meta,
                score: Math.round(score * 1000) / 1000
            };
        }

        // Respect explicit caller override when requested (e.g., benchmarks forcing consensus)
        let chosen;
        if (context.enableConsensus === true) {
            chosen = candidateScores.consensus_judge;
        } else if (context.useGraph === true || context.mode === 'graph') {
            chosen = candidateScores.graph_parallel_dag;
        } else {
            chosen = Object.values(candidateScores).sort((a, b) => b.score - a.score)[0];
        }

        const evaluatedEpisodes = [...(memCtx.episodes || [])];
        const seenEpIds = new Set(evaluatedEpisodes.map(e => e.episodeId));
        for (const ep of this.memory._readEpisodes().slice(-25)) {
            if (!ep.quarantined && !seenEpIds.has(ep.episodeId)) {
                evaluatedEpisodes.push(ep);
                seenEpIds.add(ep.episodeId);
            }
        }

        const caveats = [];
        const applicableEpisodes = [];
        for (const ep of evaluatedEpisodes) {
            const app = this.assessApplicability(ep, features);
            if (!app.applicable) {
                caveats.push({
                    episodeId: ep.episodeId,
                    domain: ep.domain,
                    strategyUsed: ep.strategyUsed,
                    warnings: app.warnings
                });
            } else if ((memCtx.episodes || []).some(me => me.episodeId === ep.episodeId)) {
                applicableEpisodes.push(ep);
            }
        }

        return {
            selectedStrategy: chosen.strategyName,
            strategyConfig: chosen,
            allCandidates: candidateScores,
            features,
            transferPrinciples,
            applicableEpisodes,
            rejectedStaleOrMismatched: caveats,
            recommendedTools: Array.from(new Set([
                ...features.suggestedTools,
                ...transferPrinciples.flatMap(p => p.recommendedTools || [])
            ]))
        };
    }

    /**
     * Distill an abstract, domain-transferable rule from a verified episode (success OR failure recovery).
     * Never stores raw answer literals — extracts mechanism, pre-condition, tool chain, and failure guard.
     */
    abstractAndLearnPrinciple({
        goal = '',
        features = {},
        strategyUsed = 'adaptive_verified',
        toolsUsed = [],
        errors = [],
        recoveryActions = [],
        verificationReport = {},
        outcome = {}
    } = {}) {
        const evidenceVerified = Boolean(verificationReport.evidenceVerified);
        const taskCompleted = Boolean(verificationReport.taskCompleted ?? outcome.taskCompleted);
        const isFailureCase = !taskCompleted || !evidenceVerified || errors.length > 0;

        // Rule: We CAN learn failure-avoidance guards from failures, AND strategy transfers from verified successes!
        // We NEVER promote an UNVERIFIED claim/success into a positive principle.
        if (!isFailureCase && !evidenceVerified) {
            return { learned: false, reason: 'positive_principle_requires_verified_evidence' };
        }

        const principles = this._readPrinciples();
        const condition = `modality=${features.modality}; depth>=${features.reasoningDepth}; quant=${features.quantitativeNeed}; web=${features.externalLookupNeed}; file=${features.fileArtifactNeed}`;
        const recommendedTools = Array.from(new Set([...(toolsUsed || []), ...(recoveryActions || []).map(r => r.fallbackTool).filter(Boolean)]));

        let actionPrinciple = '';
        let failureAvoidance = '';
        if (isFailureCase && recoveryActions.length === 0) {
            actionPrinciple = `Use explicit verification & tool-grounded checking when modality=${features.modality}`;
            failureAvoidance = errors.length > 0
                ? `Avoid blind execution without addressing [${String(errors[0]).slice(0, 120)}]`
                : `Prevent unverified completion (false success) by running EvidenceQualityAssessor`;
        } else if (recoveryActions.length > 0) {
            actionPrinciple = `Apply fallback sequence (${recoveryActions.map(r => `${r.fromTool}->${r.toTool || r.strategy}`).join(', ')}) under ${features.modality} failures`;
            failureAvoidance = `Diagnose [${recoveryActions.map(r => r.diagnosis).join(', ')}] instead of repeating failing tool`;
        } else {
            actionPrinciple = `Use strategy=${strategyUsed} with tools=[${recommendedTools.join(', ') || 'RUN_CODE/READ_URL'}] and independent verification`;
            failureAvoidance = 'Verify output constraints and cite only retrieved sources';
        }

        const idKey = `${features.modality}:${features.quantitativeNeed}:${features.externalLookupNeed}:${isFailureCase ? 'guard' : strategyUsed}`;
        let existing = principles.find(p => p.patternKey === idKey);
        if (existing) {
            existing.evidenceCount = (existing.evidenceCount || 1) + 1;
            if (!isFailureCase && evidenceVerified) {
                existing.successCount = (existing.successCount || 0) + 1;
                existing.verified = true;
                existing.confidence = Math.min(0.98, Math.round((existing.confidence + 0.08) * 1000) / 1000);
            }
            existing.recommendedTools = Array.from(new Set([...(existing.recommendedTools || []), ...recommendedTools])).slice(0, 8);
            if (failureAvoidance && !existing.failureAvoidance.includes(failureAvoidance.slice(0, 40))) {
                existing.failureAvoidance = `${existing.failureAvoidance}; ${failureAvoidance}`.slice(0, 400);
            }
            existing.updatedAt = new Date().toISOString();
        } else {
            existing = {
                principleId: `prin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                patternKey: idKey,
                domain: features.domain || 'general',
                modality: features.modality || 'general',
                reasoningDepth: features.reasoningDepth || 1,
                quantitativeNeed: Boolean(features.quantitativeNeed),
                externalLookupNeed: Boolean(features.externalLookupNeed),
                multiHopNeed: Boolean(features.multiHopNeed),
                condition,
                recommendedStrategy: isFailureCase ? 'adaptive_verified' : strategyUsed,
                recommendedTools,
                actionPrinciple,
                failureAvoidance,
                verified: Boolean(!isFailureCase && evidenceVerified),
                confidence: (!isFailureCase && evidenceVerified) ? 0.80 : 0.65,
                evidenceCount: 1,
                successCount: (!isFailureCase && evidenceVerified) ? 1 : 0,
                tokens: tokenizeNormalized(`${condition} ${actionPrinciple} ${failureAvoidance} ${recommendedTools.join(' ')} ${goal.slice(0, 80)}`),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                quarantined: false
            };
            principles.push(existing);
        }

        this._writePrinciples(principles);

        // Also update Procedural Memory when verified
        if (!isFailureCase && evidenceVerified) {
            this.memory.upsertProceduralStrategy({
                name: strategyUsed,
                domain: features.domain || 'general',
                featureSignature: features.signatureKey,
                recommendedTools,
                steps: [actionPrinciple],
                verified: true,
                success: true,
                latencyMs: outcome.latencyMs || 0,
                tokensUsed: outcome.totalTokens || 0
            });
        } else if (isFailureCase) {
            this.memory.upsertProceduralStrategy({
                name: strategyUsed,
                domain: features.domain || 'general',
                featureSignature: features.signatureKey,
                avoidWhen: [features.requiresEvidence ? 'requires_evidence_when_fast' : `failure_${features.modality}`],
                verified: false,
                success: false,
                latencyMs: outcome.latencyMs || 0,
                tokensUsed: outcome.totalTokens || 0
            });
        }

        this._updateMetaStats({ learned: true, isTransferPrinciple: true, verified: evidenceVerified, strategyUsed });
        return { learned: true, principle: existing, epistemicMode: isFailureCase ? 'failure_guard' : 'verified_transfer_principle' };
    }

    _updateMetaStats(event = {}) {
        const cur = readJsonSafe(this.metaStatsPath, {
            totalDecisions: 0,
            totalPrinciples: 0,
            verifiedTransferCount: 0,
            strategyUsage: {}
        });
        cur.totalDecisions += 1;
        cur.totalPrinciples = this._readPrinciples().length;
        if (event.verified) cur.verifiedTransferCount += 1;
        if (event.strategyUsed) cur.strategyUsage[event.strategyUsed] = (cur.strategyUsage[event.strategyUsed] || 0) + 1;
        cur.updatedAt = new Date().toISOString();
        atomicWriteJson(this.metaStatsPath, cur);
    }

    getStats() {
        const principles = this._readPrinciples();
        const raw = readJsonSafe(this.metaStatsPath, { totalDecisions: 0, verifiedTransferCount: 0, strategyUsage: {} });
        return {
            ...raw,
            activePrinciplesCount: principles.filter(p => !p.quarantined).length,
            verifiedPrinciplesCount: principles.filter(p => p.verified && !p.quarantined).length
        };
    }
}

module.exports = {
    MetaLearningEngine,
    STRATEGY_CATALOG
};
