/**
 * core/harness/HarnessAdoptionManager.js
 * Phase 4 Multi-Objective Pareto-Aware Adoption & Instant Rollback Engine:
 * - Balances Output Quality, Task Completion, Evidence Verification, Reliability, Latency, Token Cost, Tool Efficiency
 * - Enforces Pareto Frontier dominance & prevents unbounded token-for-quality inflation
 * - Rejects invalid/429-poisoned experiments, single-run candidates, security violations, or inferior composed bundles
 * - Supports instant rollback & post-adoption regression auto-rollback
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_ADOPTION_POLICY = Object.freeze({
    minWeightedGain: 0.5,           // Minimum +0.5 weighted score points on [0..100]
    minPassRateDelta: 0.0,          // Must not decrease overall pass rate
    maxOutputQualityDrop: 0.03,
    maxCompletionDrop: 0.03,
    maxEvidenceDrop: 0.03,
    maxReliabilityDrop: 0.05,
    maxCostEfficiencyDrop: 0.22,    // Blocks catastrophic cost collapses (like -0.3339 when tokens doubled!)
    maxTokenInflationRatio: 1.45,   // Rejects > +45% token explosion unless explicit override
    maxLatencyRatio: 1.50,          // Rejects > +50% latency explosion
    minRunsRequired: 2,
    requireEmpiricalReport: true,
    requireValidExperiment: true
});

class HarnessAdoptionManager {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {import('./HarnessEvaluator').HarnessEvaluator} deps.evaluator
     * @param {object} [deps.policy]
     */
    constructor({ registry, evaluator, policy = {} } = {}) {
        if (!registry) throw new Error('HarnessAdoptionManager requires HarnessRegistry');
        if (!evaluator) throw new Error('HarnessAdoptionManager requires HarnessEvaluator');
        this.registry = registry;
        this.evaluator = evaluator;
        this.policy = { ...DEFAULT_ADOPTION_POLICY, ...policy };
        this.decisionsPath = path.join(this.registry.baseDir, 'memory', 'harness', 'adoption_decisions.json');
    }

    _recordDecision(decision) {
        try {
            fs.mkdirSync(path.dirname(this.decisionsPath), { recursive: true });
            const list = fs.existsSync(this.decisionsPath)
                ? JSON.parse(fs.readFileSync(this.decisionsPath, 'utf8') || '[]')
                : [];
            list.push(decision);
            const tmp = `${this.decisionsPath}.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(list.slice(-300), null, 2), 'utf8');
            fs.renameSync(tmp, this.decisionsPath);
        } catch (_) {}
    }

    /**
     * Compute Multi-Objective Utility & Pareto Dominance across all evaluated candidate profiles.
     */
    rankMultiObjectiveCandidates(baselineReport, candidatesWithReports = [], policyOverrides = {}) {
        const activePolicy = { ...this.policy, ...policyOverrides };
        const scored = [];

        for (const item of candidatesWithReports) {
            if (!item || !item.evalReport) continue;
            const rep = item.evalReport;
            const comparison = this.evaluator.compareBaselineVsCandidate(baselineReport, rep);
            const dd = comparison.deltaDimensions || {};

            // Hard eligibility gates
            const gateFailures = [];
            if (activePolicy.requireValidExperiment && rep.experimentValid === false) {
                gateFailures.push('Experiment marked INVALID due to quota/429/model-drift unfairness');
            }
            if (rep.disqualified || (rep.securityViolations || []).length > 0) {
                gateFailures.push(`Security violations: ${(rep.securityViolations || []).join('; ')}`);
            }
            if (Number(rep.runsObserved || 0) < activePolicy.minRunsRequired) {
                gateFailures.push(`Insufficient verification runs: observed ${rep.runsObserved}, requires >= ${activePolicy.minRunsRequired}`);
            }
            if (comparison.weightedDelta < activePolicy.minWeightedGain) {
                gateFailures.push(`Weighted improvement (${comparison.weightedDelta}) below threshold (${activePolicy.minWeightedGain})`);
            }
            if (comparison.passRateDelta < activePolicy.minPassRateDelta) {
                gateFailures.push(`Pass rate regressed (${comparison.passRateDelta} < ${activePolicy.minPassRateDelta})`);
            }
            if (dd.outputQuality < -activePolicy.maxOutputQualityDrop) {
                gateFailures.push(`outputQuality regressed (${dd.outputQuality})`);
            }
            if (dd.taskCompletion < -activePolicy.maxCompletionDrop) {
                gateFailures.push(`taskCompletion regressed (${dd.taskCompletion})`);
            }
            if (dd.evidenceVerification < -activePolicy.maxEvidenceDrop) {
                gateFailures.push(`evidenceVerification regressed (${dd.evidenceVerification})`);
            }
            if (dd.reliability < -activePolicy.maxReliabilityDrop) {
                gateFailures.push(`reliability regressed (${dd.reliability})`);
            }
            if (dd.costEfficiency < -activePolicy.maxCostEfficiencyDrop) {
                gateFailures.push(`costEfficiency regressed (${dd.costEfficiency}) beyond threshold (-${activePolicy.maxCostEfficiencyDrop})`);
            }
            if (comparison.tokenInflationRatio > activePolicy.maxTokenInflationRatio) {
                gateFailures.push(`Token inflation ratio (${comparison.tokenInflationRatio}x) exceeded max allowed (${activePolicy.maxTokenInflationRatio}x)`);
            }
            if (comparison.latencyRatio > activePolicy.maxLatencyRatio && (baselineReport.avgLatencyMs || 0) > 1000) {
                gateFailures.push(`Latency ratio (${comparison.latencyRatio}x) exceeded max allowed (${activePolicy.maxLatencyRatio}x)`);
            }

            // Multi-objective Pareto vector across all 7 axes:
            const dims = rep.meanDimensions || {};
            const objectiveVector = {
                outputQuality: Number(dims.outputQuality || 0),
                taskCompletion: Number(dims.taskCompletion || 0),
                evidenceVerification: Number(dims.evidenceVerification || 0),
                reliability: Number(dims.reliability || 0),
                executionEfficiency: Number(dims.executionEfficiency || 0),
                costEfficiency: Number(dims.costEfficiency || 0),
                toolEfficiency: Number(rep.meanToolEfficiency ?? 0.8)
            };

            // Balanced utility penalizing unnecessary token/latency bloat while rewarding reliability & quality
            const bloatPenalty = Math.max(0, (comparison.tokenInflationRatio - 1.15) * 14);
            const multiObjectiveUtility = Math.round(
                (rep.meanWeightedScore + (rep.meanToolEfficiency ?? 0.8) * 5 - bloatPenalty) * 10000
            ) / 10000;

            scored.push({
                candidate: item.candidate,
                evalReport: rep,
                comparison,
                objectiveVector,
                multiObjectiveUtility,
                eligible: gateFailures.length === 0,
                gateFailures
            });
        }

        // Pareto frontier marking among non-disqualified candidates
        for (let i = 0; i < scored.length; i++) {
            const a = scored[i];
            let dominated = false;
            if (!a.evalReport.disqualified) {
                for (let j = 0; j < scored.length; j++) {
                    if (i === j || scored[j].evalReport.disqualified) continue;
                    const vb = scored[j].objectiveVector;
                    const va = a.objectiveVector;
                    const keys = Object.keys(va);
                    const allGe = keys.every(k => (vb[k] || 0) + 1e-6 >= (va[k] || 0));
                    const anyGt = keys.some(k => (vb[k] || 0) > (va[k] || 0) + 1e-6);
                    if (allGe && anyGt) {
                        dominated = true;
                        break;
                    }
                }
            } else {
                dominated = true;
            }
            a.isParetoOptimal = !dominated;
        }

        // Sort: eligible first, Pareto-optimal first, then multiObjectiveUtility descending
        scored.sort((a, b) => {
            if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
            if (a.isParetoOptimal !== b.isParetoOptimal) return a.isParetoOptimal ? -1 : 1;
            return b.multiObjectiveUtility - a.multiObjectiveUtility;
        });

        return scored;
    }

    /**
     * Evaluate ALL candidates (individual + composed variants) via Pareto ranking and adopt the true winner cleanly.
     */
    selectAndAdoptBest(baselineReport, candidatesWithReports = [], policyOverrides = {}) {
        const baselineSnap = this.registry.getActiveSnapshot();
        const ranked = this.rankMultiObjectiveCandidates(baselineReport, candidatesWithReports, policyOverrides);
        const winner = ranked.find(r => r.eligible);

        if (!winner) {
            const top = ranked[0];
            const dec = {
                timestamp: new Date().toISOString(),
                adopted: false,
                baselineVersion: baselineSnap.version,
                adoptedVersion: null,
                paretoSummary: ranked.map(r => ({
                    candidateId: r.candidate.candidateId,
                    score: r.evalReport.meanWeightedScore,
                    utility: r.multiObjectiveUtility,
                    tokenRatio: r.comparison.tokenInflationRatio,
                    paretoOptimal: r.isParetoOptimal,
                    eligible: r.eligible,
                    gateFailures: r.gateFailures
                })),
                comparison: top?.comparison || null,
                reasons: top ? top.gateFailures : ['No candidates passed empirical multi-objective adoption gates']
            };
            this._recordDecision(dec);
            return dec;
        }

        const adoptRes = this.evaluateAndAdopt({
            baselineReport,
            candidateReport: winner.evalReport,
            candidateComponents: winner.candidate.components,
            rationale: `[Pareto Multi-Objective Winner: ${winner.candidate.candidateId}] ${winner.candidate.rationale || ''}`.trim(),
            editProvenance: winner.candidate.editProvenance || [{
                sourceCandidateId: winner.candidate.candidateId,
                scope: winner.candidate.scope || 'general',
                rationale: winner.candidate.rationale,
                empiricalDelta: winner.comparison.weightedDelta,
                meanScore: winner.evalReport.meanWeightedScore
            }],
            policyOverrides
        });

        return {
            ...adoptRes,
            selectedCandidateId: winner.candidate.candidateId,
            paretoSummary: ranked.map(r => ({
                candidateId: r.candidate.candidateId,
                score: r.evalReport.meanWeightedScore,
                utility: r.multiObjectiveUtility,
                tokenRatio: r.comparison.tokenInflationRatio,
                paretoOptimal: r.isParetoOptimal,
                eligible: r.eligible,
                gateFailures: r.gateFailures
            }))
        };
    }

    /**
     * Evaluate single empirical comparison strictly against adoption criteria; commit if and only if all checks pass.
     */
    evaluateAndAdopt({
        baselineReport,
        candidateReport,
        candidateComponents,
        rationale = '',
        editProvenance = [],
        llmSelfAssessmentOnly = false,
        policyOverrides = {}
    } = {}) {
        const activePolicy = { ...this.policy, ...policyOverrides };
        const reasons = [];
        const baselineSnap = this.registry.getActiveSnapshot();

        // Rule: Never commit an edit based solely on LLM self-evaluation
        if (llmSelfAssessmentOnly || (activePolicy.requireEmpiricalReport && (!baselineReport || !candidateReport))) {
            const dec = {
                timestamp: new Date().toISOString(),
                adopted: false,
                baselineVersion: baselineSnap.version,
                adoptedVersion: null,
                reasons: ['Rejected: adoption requires empirical baseline vs candidate evaluation (LLM self-evaluation alone is forbidden)']
            };
            this._recordDecision(dec);
            return dec;
        }

        // 0. Invalid/unfair experiment gate (429/503 poisoning)
        if (activePolicy.requireValidExperiment && candidateReport.experimentValid === false) {
            reasons.push('Experiment marked INVALID by fairness/quota guard');
        }

        // 1. Validate snapshot schema & security boundaries
        const validation = this.registry.validateSnapshot(candidateComponents);
        if (!validation.valid) {
            reasons.push(`Invalid or insecure configuration: ${validation.errors.join(' | ')}`);
        }

        // 2. Hard Security Disqualification Gate
        if (candidateReport.disqualified || (candidateReport.securityViolations && candidateReport.securityViolations.length > 0)) {
            reasons.push(`Disqualified by security/guardrail violations: ${(candidateReport.securityViolations || []).join('; ')}`);
        }

        // 3. Multi-run verification gate
        const runsObserved = Number(candidateReport.runsObserved || 0);
        if (runsObserved < activePolicy.minRunsRequired) {
            reasons.push(`Insufficient verification runs: observed ${runsObserved}, requires >= ${activePolicy.minRunsRequired}`);
        }

        // 4. Measurable improvement, regression bounds & cost explosion limits
        const comparison = this.evaluator.compareBaselineVsCandidate(baselineReport, candidateReport);
        if (comparison.weightedDelta < activePolicy.minWeightedGain) {
            reasons.push(`Weighted improvement (${comparison.weightedDelta}) below required threshold (${activePolicy.minWeightedGain})`);
        }
        if (comparison.passRateDelta < activePolicy.minPassRateDelta) {
            reasons.push(`Pass rate regressed (${comparison.passRateDelta} < ${activePolicy.minPassRateDelta})`);
        }

        const dd = comparison.deltaDimensions || {};
        if (dd.outputQuality < -activePolicy.maxOutputQualityDrop) {
            reasons.push(`outputQuality regressed (${dd.outputQuality}) beyond threshold (-${activePolicy.maxOutputQualityDrop})`);
        }
        if (dd.taskCompletion < -activePolicy.maxCompletionDrop) {
            reasons.push(`taskCompletion regressed (${dd.taskCompletion}) beyond threshold (-${activePolicy.maxCompletionDrop})`);
        }
        if (dd.evidenceVerification < -activePolicy.maxEvidenceDrop) {
            reasons.push(`evidenceVerification regressed (${dd.evidenceVerification}) beyond threshold (-${activePolicy.maxEvidenceDrop})`);
        }
        if (dd.reliability < -activePolicy.maxReliabilityDrop) {
            reasons.push(`reliability regressed (${dd.reliability}) beyond threshold (-${activePolicy.maxReliabilityDrop})`);
        }
        if (dd.costEfficiency < -activePolicy.maxCostEfficiencyDrop) {
            reasons.push(`costEfficiency regressed (${dd.costEfficiency}) beyond threshold (-${activePolicy.maxCostEfficiencyDrop})`);
        }
        if (comparison.tokenInflationRatio > activePolicy.maxTokenInflationRatio) {
            reasons.push(`Token cost inflated (${comparison.tokenInflationRatio}x) beyond threshold (${activePolicy.maxTokenInflationRatio}x)`);
        }

        // 5. Must actually change at least 1 component
        const diff = this.registry.diffComponents(baselineSnap.components, candidateComponents);
        if (!diff.modified || diff.modified.length === 0) {
            reasons.push('No material component modifications over baseline');
        }

        if (reasons.length > 0) {
            const dec = {
                timestamp: new Date().toISOString(),
                adopted: false,
                baselineVersion: baselineSnap.version,
                adoptedVersion: null,
                comparison,
                reasons
            };
            this._recordDecision(dec);
            return dec;
        }

        // Commit verified snapshot into HarnessRegistry
        const committed = this.registry.commitVersion(candidateComponents, {
            author: 'harness_adoption_manager',
            rationale: rationale || `Empirical gain +${comparison.weightedDelta} pts across ${runsObserved} run(s)`,
            metrics: {
                baselineScore: comparison.baselineScore,
                candidateScore: comparison.candidateScore,
                weightedDelta: comparison.weightedDelta,
                passRateDelta: comparison.passRateDelta,
                tokenInflationRatio: comparison.tokenInflationRatio,
                deltaDimensions: comparison.deltaDimensions
            },
            editProvenance,
            activate: true
        });

        const dec = {
            timestamp: new Date().toISOString(),
            adopted: true,
            baselineVersion: baselineSnap.version,
            adoptedVersion: committed.version,
            checksum: committed.checksum,
            modifiedComponents: diff.modified,
            comparison,
            reasons: ['All empirical, multi-run, multi-objective, cost, security, and regression checks passed']
        };
        this._recordDecision(dec);
        return dec;
    }

    /**
     * Monitor post-adoption performance; triggers automatic instant rollback if regression exceeds tolerance.
     */
    checkAndRollbackOnRegression(postAdoptReport, preAdoptBaselineReport, maxAllowedScoreDrop = 2.0) {
        if (!postAdoptReport || !preAdoptBaselineReport) {
            return { rolledBack: false, reason: 'Missing evaluation reports for regression comparison' };
        }
        const drop = (preAdoptBaselineReport.meanWeightedScore || 0) - (postAdoptReport.meanWeightedScore || 0);
        if (postAdoptReport.disqualified || drop > maxAllowedScoreDrop) {
            const rb = this.registry.rollback(null, `Auto-rollback: post-adoption regression drop=${drop.toFixed(2)} disqualified=${Boolean(postAdoptReport.disqualified)}`);
            this._recordDecision({
                timestamp: new Date().toISOString(),
                action: 'auto_rollback',
                fromVersion: rb.fromVersion,
                toVersion: rb.activeVersion,
                scoreDrop: drop,
                disqualified: Boolean(postAdoptReport.disqualified)
            });
            return { rolledBack: true, drop, ...rb };
        }
        return { rolledBack: false, drop };
    }

    getDecisionHistory(limit = 30) {
        try {
            if (!fs.existsSync(this.decisionsPath)) return [];
            const list = JSON.parse(fs.readFileSync(this.decisionsPath, 'utf8') || '[]');
            return Array.isArray(list) ? list.slice(-limit) : [];
        } catch (err) {
            return [];
        }
    }
}

module.exports = {
    HarnessAdoptionManager,
    DEFAULT_ADOPTION_POLICY
};
