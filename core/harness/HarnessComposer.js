/**
 * core/harness/HarnessComposer.js
 * Phase 4 Contrastive Conflict-Free & Side-Effect-Aware COMPOSE Engine:
 * - Analyzes independent component edits for schema/scalar conflicts AND side-effect interference
 *   (e.g. token inflation + guardrails vs step-ceiling opposition)
 * - Generates multiple Pareto-aware composed variants (`composed_pareto`, `composed_focused`, `composed_full`)
 *   deduplicated by checksum so inferior bloated unions are never forced onto production!
 */

const { HARNESS_COMPONENT_NAMES, computeChecksum } = require('./HarnessRegistry');

function cloneSafe(obj) {
    return JSON.parse(JSON.stringify(obj));
}

/**
 * Multi-objective dominance helper across normalized [0..1] objectives.
 * Candidate B dominates Candidate A if B >= A on all axes and B > A on at least one.
 */
function computeObjectiveVector(report = {}) {
    const d = report.meanDimensions || {};
    return {
        outputQuality: Number(d.outputQuality || 0),
        taskCompletion: Number(d.taskCompletion || 0),
        evidenceVerification: Number(d.evidenceVerification || 0),
        reliability: Number(d.reliability || 0),
        executionEfficiency: Number(d.executionEfficiency || 0),
        costEfficiency: Number(d.costEfficiency || 0),
        toolEfficiency: Number(report.meanToolEfficiency ?? 0.8)
    };
}

function dominates(vecB, vecA) {
    const keys = Object.keys(vecA);
    let strictlyBetter = false;
    for (const k of keys) {
        if ((vecB[k] || 0) + 1e-6 < (vecA[k] || 0)) return false;
        if ((vecB[k] || 0) > (vecA[k] || 0) + 1e-6) strictlyBetter = true;
    }
    return strictlyBetter;
}

class HarnessComposer {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {import('./HarnessEvaluator').HarnessEvaluator} deps.evaluator
     */
    constructor({ registry, evaluator, options = {} } = {}) {
        if (!registry) throw new Error('HarnessComposer requires HarnessRegistry');
        if (!evaluator) throw new Error('HarnessComposer requires HarnessEvaluator');
        this.registry = registry;
        this.evaluator = evaluator;
        this.maxComposeTokenInflation = Number(options.maxComposeTokenInflation || 1.35);
    }

    /**
     * Identify Pareto-optimal candidates (no valid candidate dominates them across all 7 objectives).
     */
    computeParetoSet(candidateItems = []) {
        const valid = candidateItems.filter(it => it && it.evalReport && !it.evalReport.disqualified);
        const vectors = valid.map(it => ({ item: it, vec: computeObjectiveVector(it.evalReport) }));
        const paretoIds = new Set();
        for (let i = 0; i < vectors.length; i++) {
            let dominated = false;
            for (let j = 0; j < vectors.length; j++) {
                if (i === j) continue;
                if (dominates(vectors[j].vec, vectors[i].vec)) {
                    dominated = true;
                    break;
                }
            }
            if (!dominated) paretoIds.add(vectors[i].item.candidate.candidateId);
        }
        return paretoIds;
    }

    /**
     * Analyze side-effect interactions across compatible edits:
     * - Guardrails adding strict verification steps conflicts functionally with shrinking maxToolIterations
     * - Multiple candidates inflating token cost > maxComposeTokenInflation risks exponential token multiplier
     */
    analyzeSideEffects(existingWorking, candidate, comparison, claimedComponents = new Map()) {
        const warnings = [];
        const edits = candidate.edits || {};

        if (comparison && comparison.tokenInflationRatio > this.maxComposeTokenInflation && (comparison.weightedDelta < 25 || comparison.tokenInflationRatio >= 1.75)) {
            warnings.push({
                severity: 'high',
                type: 'token_cost_inflation',
                detail: `Candidate "${candidate.candidateId}" inflated tokens ${comparison.tokenInflationRatio}x baseline (+${comparison.tokenDelta})`
            });
        }

        // Tension: existing strict verification guardrails + incoming reduced maxToolIterations
        const hasHeavyGuardrails = Array.isArray(existingWorking.guardrails?.rules) && existingWorking.guardrails.rules.length > 3;
        const incomingIter = edits.subagentConfigs?.adaptivePrimary?.maxToolIterations;
        if (hasHeavyGuardrails && typeof incomingIter === 'number' && incomingIter < 12) {
            warnings.push({
                severity: 'medium',
                type: 'guardrail_iteration_tension',
                detail: `Lowering maxToolIterations=${incomingIter} may starve newly added verification guardrails`
            });
        }

        // Tension: merging multiple memory/systemPrompt mutations increases alwaysOn overhead
        if (edits.systemPrompts && claimedComponents.has('systemPrompts')) {
            warnings.push({
                severity: 'medium',
                type: 'prompt_compounding',
                detail: `Multiple systemPrompts edits risked compounding always-on token footprint`
            });
        }

        return warnings;
    }

    /**
     * Merge a selected ordered list of candidate items cleanly with conflict + validation tracking.
     */
    _mergeRankedCandidates(baseComponents, rankedItems, options = {}) {
        const {
            excludeHighCostBloat = false,
            lowOverheadOnlyComponents = null,
            variantLabel = 'composed'
        } = options;

        let workingComponents = cloneSafe(baseComponents);
        const editProvenance = [];
        const rejectedMerges = [];
        const sideEffectWarnings = [];
        const claimedScalarOverrides = new Map();
        const claimedComponents = new Map();

        for (const item of rankedItems) {
            const { candidate, evalReport, comparison } = item;
            if (comparison.weightedDelta <= 0 && comparison.passRateDelta <= 0) {
                rejectedMerges.push({
                    candidateId: candidate.candidateId,
                    reason: `No empirical gain over baseline (weightedDelta=${comparison.weightedDelta}, passRateDelta=${comparison.passRateDelta})`
                });
                continue;
            }
            if ((comparison.deltaDimensions?.costEfficiency || 0) < -0.20 && comparison.weightedDelta < 18) {
                if (excludeHighCostBloat) {
                    rejectedMerges.push({
                        candidateId: candidate.candidateId,
                        reason: `Excluded by cost-efficiency gate (costDelta=${comparison.deltaDimensions.costEfficiency}, tokenRatio=${comparison.tokenInflationRatio})`
                    });
                    continue;
                }
            }

            const sideEffects = this.analyzeSideEffects(workingComponents, candidate, comparison, claimedComponents);
            sideEffectWarnings.push(...sideEffects.map(w => ({ candidateId: candidate.candidateId, ...w })));
            if (excludeHighCostBloat && sideEffects.some(w => w.severity === 'high' && w.type === 'token_cost_inflation')) {
                rejectedMerges.push({
                    candidateId: candidate.candidateId,
                    reason: `Excluded due to high token_cost_inflation (${comparison.tokenInflationRatio}x baseline)`
                });
                continue;
            }

            const edits = candidate.edits || {};
            const isPrimaryWinner = item === rankedItems[0];

            for (const compName of HARNESS_COMPONENT_NAMES) {
                if (!Object.prototype.hasOwnProperty.call(edits, compName)) continue;
                if (!isPrimaryWinner && lowOverheadOnlyComponents && !lowOverheadOnlyComponents.has(compName)) {
                    rejectedMerges.push({
                        candidateId: candidate.candidateId,
                        component: compName,
                        reason: `Skipped secondary always-on component "${compName}" in focused composition to avoid context/token bloat`
                    });
                    continue;
                }

                const patch = edits[compName];
                if (!patch || typeof patch !== 'object') continue;

                const nextWorking = cloneSafe(workingComponents);
                let hadConflict = false;
                let conflictReason = '';

                if (compName === 'guardrails') {
                    const rules = new Set(nextWorking.guardrails.rules || []);
                    for (const r of (patch.appendRules || patch.rules || [])) rules.add(r);
                    nextWorking.guardrails.rules = Array.from(rules);
                    for (const [k, v] of Object.entries(patch)) {
                        if (k === 'appendRules' || k === 'rules') continue;
                        const claimKey = `guardrails.${k}`;
                        if (claimedScalarOverrides.has(claimKey) && nextWorking.guardrails[k] !== v) {
                            hadConflict = true;
                            conflictReason = `Conflict on ${claimKey} already claimed by ${claimedScalarOverrides.get(claimKey)}`;
                            break;
                        }
                        nextWorking.guardrails[k] = cloneSafe(v);
                        claimedScalarOverrides.set(claimKey, candidate.candidateId);
                    }
                } else if (compName === 'toolGuidance') {
                    const hints = new Set(nextWorking.toolGuidance.hints || []);
                    for (const h of (patch.appendHints || patch.hints || [])) hints.add(h);
                    nextWorking.toolGuidance.hints = Array.from(hints);
                } else if (compName === 'skills' || compName === 'scripts') {
                    for (const [entryName, entryVal] of Object.entries(patch)) {
                        const isExistingInBase = Boolean(baseComponents[compName]?.[entryName]);
                        const alreadyModifiedByWinner = claimedScalarOverrides.has(`${compName}.${entryName}`);
                        if (alreadyModifiedByWinner && !isExistingInBase) {
                            hadConflict = true;
                            conflictReason = `Duplicate ${compName} entry "${entryName}" already claimed by ${claimedScalarOverrides.get(`${compName}.${entryName}`)}`;
                            break;
                        }
                        if (!alreadyModifiedByWinner) {
                            nextWorking[compName][entryName] = cloneSafe(entryVal);
                            claimedScalarOverrides.set(`${compName}.${entryName}`, candidate.candidateId);
                        }
                    }
                } else if (compName === 'subagentConfigs' || compName === 'memoryPolicies' || compName === 'systemPrompts' || compName === 'pluginMcpConfigs') {
                    for (const [subKey, subVal] of Object.entries(patch)) {
                        const claimKey = `${compName}.${subKey}`;
                        if (claimedScalarOverrides.has(claimKey)) {
                            const existingSerialized = JSON.stringify(nextWorking[compName]?.[subKey]);
                            const incomingSerialized = JSON.stringify(subVal);
                            if (existingSerialized !== incomingSerialized) {
                                if (compName === 'pluginMcpConfigs' && subKey === 'hooks' && typeof subVal === 'object') {
                                    nextWorking.pluginMcpConfigs.hooks = {
                                        ...(nextWorking.pluginMcpConfigs.hooks || {}),
                                        ...cloneSafe(subVal)
                                    };
                                    continue;
                                }
                                hadConflict = true;
                                conflictReason = `Conflicting override on ${claimKey} (higher-scoring ${claimedScalarOverrides.get(claimKey)} wins)`;
                                break;
                            }
                        } else {
                            // Guard against lowering tool iterations when strict verification guardrails exist
                            if (compName === 'subagentConfigs' && subKey === 'adaptivePrimary'
                                && typeof subVal?.maxToolIterations === 'number'
                                && (workingComponents.guardrails?.rules || []).length > 3
                                && subVal.maxToolIterations < 12) {
                                hadConflict = true;
                                conflictReason = `Side-effect conflict: maxToolIterations=${subVal.maxToolIterations} risks starving strict verification rules`;
                                break;
                            }
                            nextWorking[compName][subKey] = cloneSafe(subVal);
                            claimedScalarOverrides.set(claimKey, candidate.candidateId);
                        }
                    }
                }

                if (hadConflict) {
                    rejectedMerges.push({
                        candidateId: candidate.candidateId,
                        component: compName,
                        reason: conflictReason
                    });
                    continue;
                }

                const validation = this.registry.validateSnapshot(nextWorking);
                if (!validation.valid) {
                    rejectedMerges.push({
                        candidateId: candidate.candidateId,
                        component: compName,
                        reason: `Merged snapshot failed validation: ${validation.errors.join(' | ')}`
                    });
                    continue;
                }

                if (computeChecksum(nextWorking[compName]) !== computeChecksum(workingComponents[compName])) {
                    workingComponents = nextWorking;
                    claimedComponents.set(compName, candidate.candidateId);
                    editProvenance.push({
                        component: compName,
                        sourceCandidateId: candidate.candidateId,
                        scope: candidate.scope || 'general',
                        rationale: candidate.rationale,
                        empiricalDelta: comparison.weightedDelta,
                        passRateDelta: comparison.passRateDelta,
                        meanScore: evalReport.meanWeightedScore
                    });
                }
            }
        }

        const validation = this.registry.validateSnapshot(workingComponents);
        const diff = this.registry.diffComponents(baseComponents, workingComponents);
        const checksum = computeChecksum(workingComponents);

        return {
            candidateId: `${variantLabel}_${Date.now()}`,
            variantType: variantLabel,
            scope: 'composed',
            components: workingComponents,
            checksum,
            diff,
            hasChanges: diff.modified.length > 0,
            editProvenance,
            rejectedMerges,
            sideEffectWarnings,
            validation,
            rationale: editProvenance.length > 0
                ? `[${variantLabel}] Composition of ${editProvenance.length} verified edit(s) [${diff.modified.join(', ')}]`
                : `No candidate edits cleared ${variantLabel} contrastive gates; retained baseline`
        };
    }

    /**
     * Contrastively compose Pareto-compatible edits & produce deduplicated multiple composed candidates when needed.
     */
    compose(baselineSnapshot, baselineEval, candidateProbeEvaluations = []) {
        const baseComponents = this.registry.normalizeComponents(baselineSnapshot.components);

        const rankedAll = candidateProbeEvaluations
            .filter(item => item && item.evalReport && !item.evalReport.disqualified)
            .map(item => ({
                ...item,
                comparison: this.evaluator.compareBaselineVsCandidate(baselineEval, item.evalReport)
            }))
            .sort((a, b) => {
                // Multi-objective tie-break: reward higher gain without extreme token blow-up
                const scoreA = a.comparison.weightedDelta - Math.max(0, (a.comparison.tokenInflationRatio - 1.25) * 12);
                const scoreB = b.comparison.weightedDelta - Math.max(0, (b.comparison.tokenInflationRatio - 1.25) * 12);
                return scoreB - scoreA;
            });

        const paretoIds = this.computeParetoSet(rankedAll);
        const rankedPareto = rankedAll.filter(item => paretoIds.has(item.candidate.candidateId));

        // Build up to 3 distinct composed profiles, deduplicated by checksum
        const variantsRaw = [
            this._mergeRankedCandidates(baseComponents, rankedPareto.length > 0 ? rankedPareto : rankedAll, {
                excludeHighCostBloat: true,
                lowOverheadOnlyComponents: new Set(['skills', 'scripts', 'toolGuidance']),
                variantLabel: 'composed_pareto_focused'
            }),
            this._mergeRankedCandidates(baseComponents, rankedPareto.length > 0 ? rankedPareto : rankedAll, {
                excludeHighCostBloat: true,
                lowOverheadOnlyComponents: null,
                variantLabel: 'composed_pareto_union'
            }),
            this._mergeRankedCandidates(baseComponents, rankedAll, {
                excludeHighCostBloat: false,
                lowOverheadOnlyComponents: null,
                variantLabel: 'composed_full'
            })
        ];

        const seenChecksums = new Set();
        const composedVariants = [];
        for (const v of variantsRaw) {
            if (!v.hasChanges || !v.validation.valid) continue;
            if (seenChecksums.has(v.checksum)) continue;
            seenChecksums.add(v.checksum);
            composedVariants.push(v);
        }

        // Primary composed return preserves backward compatibility with single `.compose()` callers
        // Notice: primary defaults to Pareto-focused union (avoiding uncontrolled token bloat!) or full if empty
        const primary = composedVariants[0] || variantsRaw[variantsRaw.length - 1];

        return {
            ...primary,
            candidateId: `composed_${Date.now()}`,
            paretoCandidateIds: Array.from(paretoIds),
            composedVariants
        };
    }
}

module.exports = {
    HarnessComposer,
    computeObjectiveVector,
    dominates
};
