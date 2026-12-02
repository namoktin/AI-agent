/**
 * core/harness/HarnessComposer.js
 * Recursive COMPOSE Engine:
 * Synthesizes non-conflicting improvements across probed candidates backed by empirical evidence,
 * avoiding blind concatenation and respecting security & always-on context budget caps.
 */

const { HARNESS_COMPONENT_NAMES, computeChecksum } = require('./HarnessRegistry');

function cloneSafe(obj) {
    return JSON.parse(JSON.stringify(obj));
}

class HarnessComposer {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {import('./HarnessEvaluator').HarnessEvaluator} deps.evaluator
     */
    constructor({ registry, evaluator } = {}) {
        if (!registry) throw new Error('HarnessComposer requires HarnessRegistry');
        if (!evaluator) throw new Error('HarnessComposer requires HarnessEvaluator');
        this.registry = registry;
        this.evaluator = evaluator;
    }

    /**
     * Contrastively compose non-conflicting component edits from candidates outperforming baseline.
     * Returns { composedComponents, candidateId, rationale, editProvenance, rejectedMerges, validation }.
     */
    compose(baselineSnapshot, baselineEval, candidateProbeEvaluations = []) {
        const baseComponents = this.registry.normalizeComponents(baselineSnapshot.components);
        let workingComponents = cloneSafe(baseComponents);

        // Rank valid candidates strictly by empirical gain descending
        const ranked = candidateProbeEvaluations
            .filter(item => item && item.evalReport && !item.evalReport.disqualified)
            .map(item => ({
                ...item,
                comparison: this.evaluator.compareBaselineVsCandidate(baselineEval, item.evalReport)
            }))
            .sort((a, b) => b.comparison.weightedDelta - a.comparison.weightedDelta);

        const editProvenance = [];
        const rejectedMerges = [];
        const claimedScalarOverrides = new Map(); // component.field -> winning candidateId

        for (const item of ranked) {
            const { candidate, evalReport, comparison } = item;
            if (comparison.weightedDelta <= 0 && comparison.passRateDelta <= 0) {
                rejectedMerges.push({
                    candidateId: candidate.candidateId,
                    reason: `No empirical gain over baseline (weightedDelta=${comparison.weightedDelta}, passRateDelta=${comparison.passRateDelta})`
                });
                continue;
            }

            const edits = candidate.edits || {};
            for (const compName of HARNESS_COMPONENT_NAMES) {
                if (!Object.prototype.hasOwnProperty.call(edits, compName)) continue;
                const patch = edits[compName];
                if (!patch || typeof patch !== 'object') continue;

                // Test conflict detection before merging component patch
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
                                // Special non-conflicting merge for hook booleans inside pluginMcpConfigs.hooks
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

                // Validate security, schema, and always-on budget before accepting the merged edit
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

        return {
            candidateId: `composed_${Date.now()}`,
            scope: 'composed',
            components: workingComponents,
            checksum: computeChecksum(workingComponents),
            diff,
            hasChanges: diff.modified.length > 0,
            editProvenance,
            rejectedMerges,
            validation,
            rationale: editProvenance.length > 0
                ? `Contrastive composition of ${editProvenance.length} empirically validated component edit(s) [${diff.modified.join(', ')}]`
                : 'No candidate edits cleared contrastive gain & non-conflict gates; retained baseline'
        };
    }
}

module.exports = { HarnessComposer };
