/**
 * core/harness/HarnessProposer.js
 * Recursive PROPOSE Engine:
 * Inspects answer-free execution traces, tool failures, bottlenecks & HarnessReflection domain lessons
 * to propose diverse General (INV) and Domain-Specific (DOM) harness candidate configurations.
 */

const { HARNESS_COMPONENT_NAMES } = require('./HarnessRegistry');

const ANSWER_STRIP_KEYS = new Set([
    'expected', 'expectedanswer', 'expected_answer', 'ground_truth', 'groundtruth',
    'final_answer', 'grader', 'graderverdict', 'rubric', 'answer_key', 'score_key'
]);

/**
 * Remove any grader criteria or expected benchmark answer keys before proposer sees trace evidence.
 */
function stripAnswerLeakage(input) {
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') {
        return input
            .replace(/\b(?:expected_answer|ground_truth|grader_verdict|answer_key)\s*[:=][^\n]*/gi, '[REDACTED_EVAL_FIELD]')
            .slice(0, 60000);
    }
    if (Array.isArray(input)) return input.map(stripAnswerLeakage);
    if (typeof input === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(input)) {
            if (ANSWER_STRIP_KEYS.has(String(k).toLowerCase())) continue;
            out[k] = stripAnswerLeakage(v);
        }
        return out;
    }
    return input;
}

function classifyFailureSignatures(trace = {}) {
    const sigs = new Set();
    const outText = String(trace.output || trace.result || '');
    const errText = JSON.stringify(trace.errors || trace.error || '');
    const toolCalls = Array.isArray(trace.toolCalls) ? trace.toolCalls : [];
    const qualityScore = Number(trace.qualityScore ?? trace.weightedScore ?? 100);
    const usedTokens = Number(trace.tokenUsage?.totalTokens ?? trace.tokensUsed ?? 0);
    const latencyMs = Number(trace.latencyMs || 0);

    if (toolCalls.length === 0 && (trace.requiresEvidence || qualityScore < 80)) {
        sigs.add('zero_tool_ungrounded');
    }
    if (/truncat|missing|cannot be determined|unavailable|không thể|chưa đủ/i.test(outText)) {
        sigs.add('truncation_or_refusal');
    }
    if (/429|503|timeout|aborted|quota/i.test(errText)) {
        sigs.add('quota_or_timeout');
    }
    if (trace.requiresCodeBlock && !/```[\s\S]*?```/.test(outText)) {
        sigs.add('missing_code_artifact');
    }
    if (trace.requireArtifactOnDisk && (!Array.isArray(trace.artifactPaths) || trace.artifactPaths.length === 0)) {
        sigs.add('missing_disk_artifact');
    }
    if (trace.verification && trace.verification.verified === false) {
        sigs.add('verification_deficit');
    }
    if (usedTokens > Number(trace.tokenBudget || 6000)) {
        sigs.add('high_token_cost');
    }
    if (latencyMs > Number(trace.latencyBudgetMs || 45000)) {
        sigs.add('high_latency');
    }
    if (sigs.size === 0 && qualityScore < 85) {
        sigs.add('low_completeness');
    }
    return Array.from(sigs);
}

class HarnessProposer {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {import('./HarnessReflection').HarnessReflection} [deps.reflection]
     * @param {Function} [deps.llmProposer] - Optional async ({ mission, baselineComponents, lessons, signatures }) => [{ scope, rationale, edits }]
     */
    constructor({ registry, reflection = null, llmProposer = null } = {}) {
        if (!registry) throw new Error('HarnessProposer requires HarnessRegistry');
        this.registry = registry;
        this.reflection = reflection;
        this.llmProposer = typeof llmProposer === 'function' ? llmProposer : null;
    }

    /**
     * Propose controlled candidate configurations across the 8 components.
     * Separates Invariant (INV - general) from Domain-Specific (DOM) edits and validates each candidate.
     */
    async propose(executionContext = {}, options = {}) {
        const cleanContext = stripAnswerLeakage(executionContext);
        const domain = String(cleanContext.domain || cleanContext.category || 'general').toLowerCase();
        const baselineSnap = options.baselineSnapshot || this.registry.getActiveSnapshot();
        const baseComponents = baselineSnap.components;
        const maxCandidates = Math.max(2, Number(options.maxCandidates || 4));
        const priorLessons = this.reflection
            ? this.reflection.getDomainLessons(domain, { limit: 6, adoptedOnly: true })
            : [];

        const traces = Array.isArray(cleanContext.traces) ? cleanContext.traces : [cleanContext];
        const allSignatures = Array.from(new Set(traces.flatMap(classifyFailureSignatures)));
        const rawProposals = [];

        // 1. General (Invariant / INV) Candidate A: Verification, tool grounding & anti-truncation rigor
        const invEditsA = {};
        const invReasonsA = [];
        if (allSignatures.includes('zero_tool_ungrounded') || allSignatures.includes('verification_deficit') || allSignatures.includes('low_completeness')) {
            invEditsA.guardrails = {
                appendRules: [
                    'Verify factual, numerical, and multi-hop claims via primary tool reads before final synthesis.',
                    'Perform explicit self-check against every user constraint and format instruction before outputting.'
                ],
                requireToolEvidenceForFactual: true
            };
            invReasonsA.push('Strengthen verification & evidence guardrails due to ungrounded or low-completeness trace signatures');
        }
        if (allSignatures.includes('truncation_or_refusal')) {
            invEditsA.toolGuidance = {
                appendHints: [
                    'When reading large PDFs/artifacts or spreadsheets, invoke SEARCH_ARTIFACT with space-separated co-occurrence terms or RUN_CODE full-file inspection before concluding data is missing.'
                ]
            };
            invReasonsA.push('Add multi-pass artifact/spreadsheet inspection hint to prevent premature truncation refusals');
        }
        if (allSignatures.includes('missing_disk_artifact') || allSignatures.includes('missing_code_artifact')) {
            invEditsA.guardrails = {
                ...(invEditsA.guardrails || {}),
                appendRules: [
                    ...((invEditsA.guardrails && invEditsA.guardrails.appendRules) || []),
                    'When deliverables or code are requested, materialize verified non-empty code blocks or disk files and confirm exitCode===0 / byte size > 0.'
                ]
            };
            invReasonsA.push('Enforce tangible code/file deliverable verification');
        }
        if (Object.keys(invEditsA).length === 0) {
            invEditsA.guardrails = {
                appendRules: ['Cross-check edge cases and required precision/rounding rules prior to final synthesis.']
            };
            invReasonsA.push('Baseline general verification hardening across general tasks');
        }
        rawProposals.push({
            id: 'cand_inv_rigor',
            scope: 'general',
            dim: 'INV',
            domain: 'general',
            rationale: invReasonsA.join('; '),
            edits: invEditsA
        });

        // 2. General (Invariant / INV) Candidate B: Efficiency, memory recall & loop resilience
        const invEditsB = {
            memoryPolicies: {
                injectAdaptiveExperiences: true,
                maxInjectedExperiences: Math.min(8, Math.max(4, Number(baseComponents.memoryPolicies?.maxInjectedExperiences || 5) + 1))
            },
            pluginMcpConfigs: {
                hooks: {
                    ...(baseComponents.pluginMcpConfigs?.hooks || {}),
                    trimOversizedToolOutput: true,
                    warnOnUnverifiedZeroToolClaim: true,
                    enableMultiPathRecoveryHint: true
                }
            }
        };
        const invReasonsB = ['Enable adaptive experience recall and tool-loop recovery hooks to reduce wasted tokens and latency'];
        if (allSignatures.includes('quota_or_timeout') || allSignatures.includes('high_latency')) {
            invEditsB.subagentConfigs = {
                adaptivePrimary: {
                    temperature: 0.25,
                    maxToolIterations: Math.max(8, Number(baseComponents.subagentConfigs?.adaptivePrimary?.maxToolIterations || 15) - 2)
                }
            };
            invReasonsB.push('Tighten adaptive step ceiling and lower temperature slightly to stay within wall-clock & quota budget');
        }
        rawProposals.push({
            id: 'cand_inv_efficiency',
            scope: 'general',
            dim: 'INV',
            domain: 'general',
            rationale: invReasonsB.join('; '),
            edits: invEditsB
        });

        // 3. Domain-Specific (DOM) Candidate: On-demand Skill + Domain Tool Guidance + Optional Script
        const safeDom = domain.replace(/[^a-z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'general';
        const domSkillName = `domain_${safeDom}_playbook`;
        const lessonNote = priorLessons.length > 0
            ? `Prior lesson (${priorLessons[0].adoptedVersion || 'hist'}): ${priorLessons[0].lesson}`
            : `Execute domain-specific verification workflow for ${safeDom}`;

        const domEdits = {
            skills: {
                ...(baseComponents.skills || {}),
                [domSkillName]: {
                    name: domSkillName,
                    domain: safeDom,
                    description: `Targeted multi-step verification & error-avoidance playbook for ${safeDom} tasks.`,
                    procedure: [
                        `1. Identify primary data sources and exact constraints required for ${safeDom}.`,
                        `2. ${lessonNote}`,
                        `3. Validate output completeness, evidence links, and zero placeholder stubs.`
                    ].join('\n')
                }
            },
            toolGuidance: {
                hints: [
                    ...(Array.isArray(baseComponents.toolGuidance?.hints) ? baseComponents.toolGuidance.hints : []),
                    `For [${safeDom}] tasks: consult skill "${domSkillName}" and verify all domain-specific edge conditions programmatically.`
                ]
            }
        };
        if (safeDom === 'coding' || safeDom === 'coding_tasks' || safeDom === 'multi_step' || safeDom === 'multi_step_tasks') {
            domEdits.scripts = {
                ...(baseComponents.scripts || {}),
                [`verify_${safeDom}.py`]: {
                    description: `Deterministic edge-case verification template for ${safeDom}`,
                    code: 'import json, sys\n\ndef verify_numeric(val, lo=None, hi=None):\n    assert val is not None\n    if lo is not None: assert val >= lo\n    if hi is not None: assert val <= hi\n    return True\n'
                }
            };
        }
        rawProposals.push({
            id: `cand_dom_${safeDom}`,
            scope: 'domain',
            dim: 'DOM',
            domain: safeDom,
            rationale: priorLessons.length > 0
                ? `Apply domain playbook incorporating prior reflection lesson: "${priorLessons[0].lesson}"`
                : `Add lightweight on-demand skill & verification workflow specialized for ${safeDom} without bloating always-on prompts`,
            edits: domEdits
        });

        // 4. Optional LLM-backed candidate proposals (via DI callback — strictly validated before admission)
        if (this.llmProposer) {
            try {
                const llmCandidates = await this.llmProposer({
                    context: cleanContext,
                    signatures: allSignatures,
                    domain: safeDom,
                    priorLessons,
                    baselineComponents: baseComponents,
                    editableComponents: HARNESS_COMPONENT_NAMES
                });
                if (Array.isArray(llmCandidates)) {
                    for (let i = 0; i < llmCandidates.length; i++) {
                        const c = llmCandidates[i];
                        if (c && typeof c === 'object' && c.edits && typeof c.edits === 'object') {
                            rawProposals.push({
                                id: c.id || `cand_llm_${i + 1}`,
                                scope: c.scope === 'domain' ? 'domain' : 'general',
                                dim: c.scope === 'domain' ? 'DOM' : 'INV',
                                domain: c.domain || safeDom,
                                rationale: String(c.rationale || 'LLM contrastive trace proposal'),
                                edits: stripAnswerLeakage(c.edits)
                            });
                        }
                    }
                }
            } catch (_) {}
        }

        // Validate every proposal through HarnessRegistry before returning (reject invalid or insecure edits)
        const baselineAlwaysOn = this.registry.measureAlwaysOnChars(baseComponents);
        const validated = [];
        const rejected = [];

        for (const prop of rawProposals) {
            if (validated.length >= maxCandidates) break;
            const materialized = this.registry.materializeCandidate(baseComponents, prop.edits);
            const validation = this.registry.validateSnapshot(materialized);
            if (!validation.valid) {
                rejected.push({
                    id: prop.id,
                    rationale: prop.rationale,
                    errors: validation.errors
                });
                continue;
            }
            const diff = this.registry.diffComponents(baseComponents, materialized);
            if (diff.modified.length === 0) {
                continue;
            }
            validated.push({
                candidateId: prop.id,
                scope: prop.scope,
                dim: prop.dim,
                domain: prop.domain,
                rationale: prop.rationale,
                parentVersion: baselineSnap.version,
                edits: prop.edits,
                components: materialized,
                diff,
                alwaysOnDelta: this.registry.measureAlwaysOnChars(materialized) - baselineAlwaysOn,
                validation
            });
        }

        return {
            baselineVersion: baselineSnap.version,
            domain: safeDom,
            signatures: allSignatures,
            priorLessonsCount: priorLessons.length,
            candidates: validated,
            rejectedProposals: rejected
        };
    }
}

module.exports = {
    HarnessProposer,
    stripAnswerLeakage,
    classifyFailureSignatures
};
