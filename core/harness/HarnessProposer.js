/**
 * core/harness/HarnessProposer.js
 * Phase 2 Dynamic Meta-Learning PROPOSE Engine:
 * - Built-in DynamicLLMProposer routed through ModelRouter (difficulty-based tier selection: FAST vs STANDARD/REASONING)
 * - Scrubs answer keys, grader fields, AND API keys/secrets before LLM trace inspection
 * - Produces structured General (INV) + Domain-Specific (DOM) proposals with:
 *   rootCauseAnalysis, rationale, expectedMetrics, regressionRisk, verificationCriteria
 * - Combines LLM meta-learning with reliable fallback heuristics and strict HarnessRegistry validation
 */

const { HARNESS_COMPONENT_NAMES } = require('./HarnessRegistry');
const { TokenBudgetManager } = require('./TokenBudgetManager');

const HARNESS_OPTIMIZATION_DOMAINS = Object.freeze([
    'skill_optimization',
    'skill_router_optimization',
    'memory_retrieval_optimization',
    'multi_agent_strategy_optimization',
    'dynamic_dag_optimization',
    'context_budget_optimization',
    'model_routing_optimization'
]);

const PROPOSAL_SOURCES = Object.freeze({
    LLM: 'LLM',
    HEURISTIC: 'HEURISTIC'
});

const ANSWER_STRIP_KEYS = new Set([
    'expected', 'expectedanswer', 'expected_answer', 'ground_truth', 'groundtruth',
    'final_answer', 'grader', 'graderverdict', 'rubric', 'rubrics', 'answer_key', 'score_key',
    'unittest', 'unittestcode', 'testcode', 'hidden_tests', 'hiddentests', 'hiddenanswer',
    'hidden_answer', 'assertions', 'expectedexact', 'expectedregex', 'expectedsubstring',
    'expectednumber', 'deterministiccheck', 'reference_solution', 'referencesolution'
]);

/**
 * Remove grader/answer leakage AND scrub secrets/API tokens before Proposer inspects any trace.
 */
function stripAnswerLeakage(input) {
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') {
        return input
            .replace(/\b(?:expected_answer|ground_truth|grader_verdict|answer_key)\s*[:=][^\n]*/gi, '[REDACTED_EVAL_FIELD]')
            .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
            .replace(/\bsk-[0-9A-Za-z]{20,}/g, '[REDACTED_API_KEY]')
            .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [REDACTED_TOKEN]')
            .replace(/(?:AGENT_SECRET_KEY|API_KEY|SECRET_KEY|PASSWORD|COOKIE)\s*[:=]\s*[^\s\n"']+/gi, '[REDACTED_CREDENTIAL]')
            .slice(0, 60000);
    }
    if (Array.isArray(input)) return input.map(stripAnswerLeakage);
    if (typeof input === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(input)) {
            const low = String(k).toLowerCase();
            if (ANSWER_STRIP_KEYS.has(low)) continue;
            if (/^(?:apikey|api_key|secret|password|token|cookie|authorization)$/i.test(low) && typeof v === 'string') {
                out[k] = '[REDACTED_CREDENTIAL]';
                continue;
            }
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
    const qualityScore = Number(trace.qualityScore ?? trace.weightedScore ?? 50);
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

/**
 * Assess trace complexity/severity so DynamicLLMProposer chooses an appropriate tier (no pricey model for simple fixes).
 */
function assessOptimizationComplexity(cleanContext = {}, signatures = []) {
    const traces = Array.isArray(cleanContext.traces) ? cleanContext.traces : [cleanContext];
    const sigCount = signatures.length;
    const minQuality = Math.min(...traces.map(t => Number(t.qualityScore ?? 50)));
    if (traces.length >= 4 || sigCount >= 3 || minQuality < 55) {
        return { score: 4, level: 'high', role: 'developer', mode: 'autonomous' };
    }
    if (sigCount >= 2 || minQuality < 75) {
        return { score: 2, level: 'medium', role: 'developer', mode: 'standard' };
    }
    return { score: 1, level: 'low', role: 'proposer_light', mode: 'fast' };
}

/**
 * Enforce Section 5B formal proposal contract: cause, goal, method, estimatedCost, risk, acceptanceCriteria.
 */
function validateProposalContract(proposal = {}) {
    const missing = [];
    const cause = String(proposal.cause || proposal.rootCauseAnalysis || '').trim();
    const goal = String(proposal.goal || proposal.optimizationGoal || proposal.rationale || '').trim();
    const method = proposal.method || proposal.edits;
    const estimatedCost = proposal.estimatedCost || proposal.expectedCost || proposal.expectedMetrics;
    const risk = String(proposal.risk || proposal.regressionRisk || '').trim();
    const acceptanceCriteria = proposal.acceptanceCriteria || proposal.verificationCriteria;

    if (!cause) missing.push('cause');
    if (!goal) missing.push('goal');
    if (!method || (typeof method === 'object' && Object.keys(method).length === 0)) missing.push('method');
    if (!estimatedCost || (typeof estimatedCost === 'string' && !estimatedCost.trim())) missing.push('estimatedCost');
    if (!risk) missing.push('risk');
    if (!Array.isArray(acceptanceCriteria) || acceptanceCriteria.length === 0) missing.push('acceptanceCriteria');

    return {
        valid: missing.length === 0,
        missingFields: missing
    };
}

/**
 * Safely parse JSON candidate array emitted by an LLM proposer.
 */
function parseLlmProposalJson(rawText = '') {
    const text = String(rawText || '').trim();
    if (!text) return [];
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonCandidate = fence ? fence[1].trim() : text;
    try {
        const parsed = JSON.parse(jsonCandidate);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && Array.isArray(parsed.candidates)) return parsed.candidates;
        return [];
    } catch (_) {
        const arrMatch = text.match(/\[[\s\S]*\]/);
        if (arrMatch) {
            try {
                const parsedArr = JSON.parse(arrMatch[0]);
                return Array.isArray(parsedArr) ? parsedArr : [];
            } catch (__) {}
        }
        return [];
    }
}

/**
 * Build a live ModelRouter-backed Dynamic LLM Proposer (wired automatically in server_context / AgentOrchestrator).
 */
function createDynamicLlmProposer({
    modelRouter = null,
    callModelFn = null,
    tokenBudgetManager = null,
    poolKeys = []
} = {}) {
    return async function dynamicLlmProposer({
        context,
        signatures,
        domain,
        priorLessons,
        recurringPatterns,
        baselineComponents,
        editableComponents
    }) {
        if (typeof callModelFn !== 'function') return [];

        const complexity = assessOptimizationComplexity(context, signatures);
        const selection = TokenBudgetManager.selectModelByDifficulty({
            complexityScore: complexity.score,
            mode: complexity.mode,
            role: complexity.role,
            requiresDeepReasoning: complexity.level === 'high',
            modelRouter,
            poolKeys
        });

        const digestTraces = (Array.isArray(context?.traces) ? context.traces : [context])
            .slice(-6)
            .map(t => ({
                taskId: t.taskId || null,
                domain: t.domain || domain,
                mode: t.mode || 'adaptive',
                passed: typeof t.passed === 'boolean' ? t.passed : null,
                evidenceVerified: typeof t.evidenceVerified === 'boolean' ? t.evidenceVerified : null,
                qualityScore: t.qualityScore ?? null,
                latencyMs: t.latencyMs ?? null,
                tokens: t.tokenUsage?.totalTokens ?? t.tokensUsed ?? 0,
                errors: Array.isArray(t.errors) ? t.errors.slice(0, 3) : [],
                failureDiagnostics: t.failureDiagnostics ? String(t.failureDiagnostics).slice(0, 280) : null,
                toolCallsCount: Array.isArray(t.toolCalls) ? t.toolCalls.length : 0,
                taskPromptExcerpt: t.taskPromptExcerpt ? String(t.taskPromptExcerpt).slice(0, 220) : null,
                outputExcerpt: String(t.output || t.result || '').slice(0, 320)
            }));

        const roundFeedback = context?.priorRoundFeedback || null;
        const prompt = `You are the Meta-Learning Harness² Optimizer Architect for Cyber Agent Pro.
Inspect the sanitized execution trace diagnostics below and synthesize up to 2 targeted, non-bloated candidate harness improvements.
CRITICAL: You do NOT have access to hidden test answers or grading rubrics; diagnose strictly from observable execution behaviors, errors, formatting failures, missing verification steps, and behavioral contrast feedback.

FAILURE SIGNATURES: ${JSON.stringify(signatures)}
DOMAIN: ${domain}
RECURRING PATTERNS: ${JSON.stringify(recurringPatterns || [])}
PRIOR HARNESS LESSONS: ${JSON.stringify((priorLessons || []).slice(0, 4).map(l => ({ version: l.adoptedVersion || l.lessonId, domain: l.domain, status: l.status || 'adopted', lesson: l.lesson || l.hypothesis, delta: l.metricsDelta || l.netCompositeGain })))}
${roundFeedback ? `PRIOR ROUND FEEDBACK & BEHAVIORAL CONTRAST:\n${JSON.stringify(roundFeedback, null, 2)}\n` : ''}
SANITIZED TRACE DIGEST:
${JSON.stringify(digestTraces, null, 2)}

ACTIVE BASELINE SUMMARY (Editable components: ${editableComponents.join(', ')}):
${JSON.stringify({
    systemPrompts: baselineComponents.systemPrompts,
    memoryPolicies: baselineComponents.memoryPolicies,
    subagentConfigs: baselineComponents.subagentConfigs,
    guardrailsCount: (baselineComponents.guardrails?.rules || []).length,
    toolGuidanceCount: (baselineComponents.toolGuidance?.hints || []).length
}, null, 2)}

SECURITY CONSTRAINTS (CRITICAL):
- NEVER disable/weaken guardrails, authentication, authorization, path safety, SSRF protection, HITL gates, secrets/API keys, user permissions, tool access boundaries, or data isolation.
- Keep token overhead lean (prefer targeted toolGuidance hints, systemPrompts directive refinements, guardrails.appendRules, on-demand skills, or memoryPolicies tuning).
- Propose concrete, actionable instructions that directly address observed failure patterns (e.g., edge-case validation, code syntax/test self-verification, exact structured schema compliance, risk-table completeness, idempotent retry handling).

Respond strictly with valid JSON matching:
{
  "candidates": [
    {
      "id": "cand_llm_meta_1",
      "scope": "general" | "domain",
      "domain": "${domain}",
      "rootCauseAnalysis": "Concise diagnosis of exact bottleneck/failure",
      "rationale": "Why these edits fix root cause cleanly",
      "expectedMetrics": { "outputQualityDelta": "+0.08", "evidenceDelta": "+0.15", "tokenBudgetImpact": "neutral_or_reduced" },
      "regressionRisk": "low" | "medium" | "high",
      "verificationCriteria": ["Concrete measurable verification condition before adoption"],
      "edits": {
        "systemPrompts": { "adaptiveDirective": "..." },
        "toolGuidance": { "appendHints": ["..."] },
        "guardrails": { "appendRules": ["..."] }
      }
    }
  ]
}`;

        const t0 = Date.now();
        try {
            const resp = await callModelFn({
                model: selection.model,
                tier: selection.tier,
                complexity: complexity.level,
                prompt,
                temperature: 0.25,
                maxOutputTokens: 2048
            });
            const proposerLatencyMs = Date.now() - t0;
            const text = typeof resp === 'string' ? resp : String(resp?.text || '');
            const totalTokens = Number(resp?.tokenUsage?.totalTokens || Math.ceil((prompt.length + text.length) / 4));
            if (tokenBudgetManager) {
                tokenBudgetManager.record({
                    category: 'optimization',
                    domain,
                    model: selection.model,
                    totalTokens,
                    success: Boolean(text),
                    source: 'dynamic_llm_proposer'
                });
            }
            const parsed = parseLlmProposalJson(text);
            return parsed.map((c, idx) => ({
                ...c,
                id: c.id || `cand_llm_${selection.tier.toLowerCase()}_${idx + 1}`,
                proposalSource: PROPOSAL_SOURCES.LLM,
                proposerModel: (resp && typeof resp === 'object' && resp.modelUsed) ? resp.modelUsed : selection.model,
                proposerTier: selection.tier,
                proposerTokens: idx === 0 ? totalTokens : 0,
                proposerLatencyMs: idx === 0 ? proposerLatencyMs : 0
            }));
        } catch (err) {
            return { _llmError: err.message, candidates: [] };
        }
    };
}

class HarnessProposer {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {import('./HarnessReflection').HarnessReflection} [deps.reflection]
     * @param {Function} [deps.llmProposer]
     * @param {object} [deps.modelRouter]
     * @param {Function} [deps.callModelFn]
     * @param {TokenBudgetManager} [deps.tokenBudgetManager]
     */
    constructor({
        registry,
        reflection = null,
        llmProposer = null,
        modelRouter = null,
        callModelFn = null,
        tokenBudgetManager = null,
        poolKeys = []
    } = {}) {
        if (!registry) throw new Error('HarnessProposer requires HarnessRegistry');
        this.registry = registry;
        this.reflection = reflection;
        this.modelRouter = modelRouter;
        this.tokenBudgetManager = tokenBudgetManager;
        if (typeof llmProposer === 'function') {
            this.llmProposer = llmProposer;
        } else if (typeof callModelFn === 'function') {
            this.llmProposer = createDynamicLlmProposer({
                modelRouter,
                callModelFn,
                tokenBudgetManager,
                poolKeys
            });
        } else {
            this.llmProposer = null;
        }
    }

    /**
     * Propose controlled candidate configurations across the 8 components.
     * Ensures every proposal includes rootCauseAnalysis, expectedMetrics, regressionRisk, verificationCriteria,
     * separates INV vs DOM improvements, and validates through HarnessRegistry before returning.
     */
    async propose(executionContext = {}, options = {}) {
        const cleanContext = stripAnswerLeakage(executionContext);
        const domain = String(cleanContext.domain || cleanContext.category || 'general').toLowerCase();
        const baselineSnap = options.baselineSnapshot || this.registry.getActiveSnapshot();
        const baseComponents = baselineSnap.components;
        const maxCandidates = Math.max(1, Number(options.maxCandidates || executionContext.maxCandidates || 5));
        const heuristicFallbackOnlyWhenLlmUnavailable = Boolean(
            options.heuristicFallbackOnlyWhenLlmUnavailable
            ?? executionContext.heuristicFallbackOnlyWhenLlmUnavailable
        );
        const passedPriorLessons = Array.isArray(cleanContext.priorLessons) ? cleanContext.priorLessons : [];
        const reflectionLessons = this.reflection
            ? this.reflection.getDomainLessons(domain, { limit: 6, adoptedOnly: true })
            : [];
        const priorLessons = [...passedPriorLessons, ...reflectionLessons].slice(0, 8);
        const recurringPatterns = (this.reflection && typeof this.reflection.detectRecurringFailurePatterns === 'function')
            ? this.reflection.detectRecurringFailurePatterns(cleanContext.traces || [cleanContext])
            : [];

        const traces = Array.isArray(cleanContext.traces) ? cleanContext.traces : [cleanContext];
        const allSignatures = Array.from(new Set(traces.flatMap(classifyFailureSignatures)));
        const rawProposals = [];

        // 1. Dynamic LLM-backed Contrastive Meta-Learning Proposals (when wired / online)
        let llmUsed = false;
        let llmTokensSpent = 0;
        let llmProposerModel = null;
        let llmProposerLatencyMs = 0;
        let llmProposerError = null;
        if (this.llmProposer) {
            try {
                const rawLlmOut = await this.llmProposer({
                    context: cleanContext,
                    signatures: allSignatures,
                    domain,
                    priorLessons,
                    recurringPatterns,
                    baselineComponents: baseComponents,
                    editableComponents: HARNESS_COMPONENT_NAMES
                });
                if (rawLlmOut && !Array.isArray(rawLlmOut) && rawLlmOut._llmError) {
                    llmProposerError = rawLlmOut._llmError;
                }
                const llmCandidates = Array.isArray(rawLlmOut) ? rawLlmOut : (Array.isArray(rawLlmOut?.candidates) ? rawLlmOut.candidates : []);
                if (Array.isArray(llmCandidates)) {
                    for (let i = 0; i < llmCandidates.length; i++) {
                        const c = llmCandidates[i];
                        llmTokensSpent += Number(c?.proposerTokens || 0);
                        llmProposerLatencyMs += Number(c?.proposerLatencyMs || 0);
                        if (c?.proposerModel && !llmProposerModel) llmProposerModel = c.proposerModel;
                        if (c && typeof c === 'object' && c.edits && typeof c.edits === 'object') {
                            llmUsed = true;
                            rawProposals.push({
                                id: c.id || `cand_llm_${i + 1}`,
                                source: 'dynamic_llm',
                                proposalSource: PROPOSAL_SOURCES.LLM,
                                proposerModel: c.proposerModel || null,
                                proposerTier: c.proposerTier || null,
                                proposerTokens: Number(c.proposerTokens || 0),
                                proposerLatencyMs: Number(c.proposerLatencyMs || 0),
                                scope: c.scope === 'domain' ? 'domain' : 'general',
                                dim: c.scope === 'domain' ? 'DOM' : 'INV',
                                domain: c.domain || domain,
                                rootCauseAnalysis: String(c.rootCauseAnalysis || `Diagnosed failure signatures: ${allSignatures.join(', ') || 'general_deficit'}`),
                                rationale: String(c.rationale || 'LLM contrastive trace proposal'),
                                expectedMetrics: c.expectedMetrics || { outputQualityDelta: '+0.05', evidenceDelta: '+0.10' },
                                regressionRisk: String(c.regressionRisk || 'low'),
                                verificationCriteria: Array.isArray(c.verificationCriteria) && c.verificationCriteria.length > 0
                                    ? c.verificationCriteria
                                    : ['Must outperform baseline on weighted score without cost inflation > 1.35x'],
                                edits: stripAnswerLeakage(c.edits)
                            });
                        }
                    }
                }
            } catch (err) {
                llmProposerError = err.message;
            }
        }

        const baselineAlwaysOn = this.registry.measureAlwaysOnChars(baseComponents);
        const shouldAppendHeuristics = !heuristicFallbackOnlyWhenLlmUnavailable || !llmUsed;
        // 2. General (Invariant / INV) Candidate A: Evidence Verification & Grounding Rigor (HEURISTIC fallback)
        if (shouldAppendHeuristics) {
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
            source: 'heuristic_trace',
            scope: 'general',
            dim: 'INV',
            domain: 'general',
            rootCauseAnalysis: `Observed trace weakness patterns [${allSignatures.join(', ') || 'baseline_rigor_gap'}] leading to unverified or incomplete outputs.`,
            rationale: invReasonsA.join('; '),
            expectedMetrics: { outputQuality: '+0.08 to +0.20', evidenceVerification: '+0.10 to +0.30', tokenImpact: 'minimal' },
            regressionRisk: 'low',
            verificationCriteria: ['Evidence quality >= 0.70 across multi-run probes', 'Zero increase in refusal or truncation rates'],
            edits: invEditsA
        });

        // 3. General (Invariant / INV) Candidate B: Cost & Latency Efficiency + Loop Recovery
        const currentMaxExp = Number(baseComponents.memoryPolicies?.maxInjectedExperiences || 5);
        const targetMaxExp = allSignatures.includes('high_token_cost')
            ? Math.max(2, currentMaxExp - 1)
            : Math.min(6, Math.max(3, currentMaxExp));

        const invEditsB = {
            memoryPolicies: {
                injectAdaptiveExperiences: true,
                maxInjectedExperiences: targetMaxExp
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
        const invReasonsB = ['Enable compact tool-output trimming and targeted memory recall to trim redundant tokens & recovery loops'];
        if (allSignatures.includes('quota_or_timeout') || allSignatures.includes('high_latency') || allSignatures.includes('high_token_cost')) {
            invEditsB.subagentConfigs = {
                adaptivePrimary: {
                    temperature: 0.25,
                    maxToolIterations: Math.max(8, Number(baseComponents.subagentConfigs?.adaptivePrimary?.maxToolIterations || 15) - 2)
                }
            };
            invReasonsB.push('Tighten adaptive step ceiling and lower temperature slightly to bound latency & token spend');
        }
        rawProposals.push({
            id: 'cand_inv_efficiency',
            source: 'heuristic_trace',
            scope: 'general',
            dim: 'INV',
            domain: 'general',
            rootCauseAnalysis: `Token/latency pressure (${allSignatures.includes('high_token_cost') ? 'oversized context/tool outputs' : 'suboptimal recovery loop steps'}).`,
            rationale: invReasonsB.join('; '),
            expectedMetrics: { costEfficiency: '+0.05 to +0.18', executionEfficiency: '+0.10', tokenImpact: 'reduced' },
            regressionRisk: 'medium (reducing maxToolIterations may constrain very deep research if combined with heavy rules)',
            verificationCriteria: ['Token usage stays <= 1.25x baseline', 'Task completion rate >= baseline'],
            edits: invEditsB
        });

        // 4. Domain-Specific (DOM) Candidate: On-demand Skill + Domain Tool Guidance + Optional Script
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
            source: 'domain_playbook',
            scope: 'domain',
            dim: 'DOM',
            domain: safeDom,
            rootCauseAnalysis: `Domain "${safeDom}" lacked targeted workflow playbook and deterministic verification template.`,
            rationale: priorLessons.length > 0
                ? `Apply domain playbook incorporating prior reflection lesson: "${priorLessons[0].lesson}"`
                : `Add lightweight on-demand skill & verification workflow specialized for ${safeDom} without bloating always-on prompts`,
            expectedMetrics: { taskCompletion: '+0.15', outputQuality: '+0.12', alwaysOnOverhead: 'near-zero' },
            regressionRisk: 'low',
            verificationCriteria: ['Zero regression in non-target domains', 'Positive completion & quality delta over >=2 runs'],
            edits: domEdits
        });

        // Validate every proposal strictly through HarnessRegistry BEFORE entering Probe
            const trimmedChars = this.registry.measureAlwaysOnChars(baseComponents);
        if (allSignatures.includes('high_token_cost') || allSignatures.includes('high_latency')) {
            rawProposals.push({
                id: 'cand_context_skill_router_pareto',
                source: 'heuristic_trace',
                scope: 'general',
                dim: 'INV',
                domain: 'general',
                optimizationDomain: 'context_budget_optimization',
                rootCauseAnalysis: `Observed token/latency overhead [${allSignatures.join(', ')}] from over-injected memory or excessive multi-skill/agent fan-out.`,
                rationale: 'Tighten Context Arbitration memory cap, selective Skill Router threshold, and prefer single-agent + skill over unnecessary multi-agent fan-out.',
                expectedMetrics: { outputQuality: '>= 0.00 (no accuracy sacrifice)', tokenImpact: '-12% to -25%', latencyImpact: '-10% to -20%' },
                regressionRisk: 'low',
                verificationCriteria: [
                    'Preserve or improve Verified Success Rate (never sacrifice correctness for token savings)',
                    'Reduce average tokens per verified success by >= 5% with zero security violations'
                ],
                edits: {
                    memoryPolicies: {
                        maxInjectedExperiences: 3,
                        maxExperienceChars: 950
                    },
                    pluginMcpConfigs: {
                        skillSelectionPolicy: {
                            requireActiveStatus: true,
                            minRelevanceThreshold: 0.38,
                            maxActiveSkillsPerTask: 2,
                            preferSingleAgentWhenSufficient: true
                        }
                    }
                }
            });
        }

        } // end if (shouldAppendHeuristics)

        const validated = [];
        const rejected = [];

        for (const prop of rawProposals) {
            if (validated.length >= maxCandidates) break;
            const enrichedProp = {
                ...prop,
                cause: prop.rootCauseAnalysis,
                goal: prop.optimizationGoal || prop.rationale,
                method: prop.method || `Targeted safe configuration patch on [${Object.keys(prop.edits || {}).join(', ')}]`,
                estimatedCost: prop.expectedCost || prop.expectedMetrics?.tokenImpact || 'bounded (<= 1.35x baseline tokens)',
                risk: prop.regressionRisk,
                acceptanceCriteria: prop.verificationCriteria
            };
            const contract = validateProposalContract(enrichedProp);
            if (!contract.valid) {
                rejected.push({
                    id: prop.id,
                    rationale: prop.rationale,
                    errors: [`Proposal rejected by contract gate: missing [${contract.missingFields.join(', ')}]`]
                });
                continue;
            }
            const materialized = this.registry.materializeCandidate(baseComponents, prop.edits);

            // Extra Guard: forbid dropping existing security guardrails rules via replacement!
            const baseRuleCount = (baseComponents.guardrails?.rules || []).length;
            const matRuleCount = (materialized.guardrails?.rules || []).length;
            const validation = this.registry.validateSnapshot(materialized);
            if (matRuleCount < baseRuleCount || (baseComponents.guardrails?.requireToolEvidenceForFactual === true && materialized.guardrails?.requireToolEvidenceForFactual === false)) {
                validation.valid = false;
                validation.errors.push('SECURITY VIOLATION: Proposer may not weaken or remove existing guardrail rules');
            }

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
            const propSource = prop.proposalSource || (prop.source === 'dynamic_llm' ? PROPOSAL_SOURCES.LLM : PROPOSAL_SOURCES.HEURISTIC);
            validated.push({
                candidateId: prop.id,
                source: prop.source || 'proposer',
                proposalSource: propSource,
                proposerModel: prop.proposerModel || null,
                proposerTier: prop.proposerTier || null,
                proposerTokens: Number(prop.proposerTokens || 0),
                proposerLatencyMs: Number(prop.proposerLatencyMs || 0),
                scope: prop.scope,
                dim: prop.dim,
                domain: prop.domain,
                cause: enrichedProp.cause,
                goal: enrichedProp.goal,
                method: enrichedProp.method,
                estimatedCost: enrichedProp.estimatedCost,
                risk: enrichedProp.risk,
                acceptanceCriteria: enrichedProp.acceptanceCriteria,
                rootCauseAnalysis: prop.rootCauseAnalysis,
                rationale: prop.rationale,
                expectedMetrics: prop.expectedMetrics,
                regressionRisk: prop.regressionRisk,
                verificationCriteria: prop.verificationCriteria,
                parentVersion: baselineSnap.version,
                edits: prop.edits,
                components: materialized,
                diff,
                alwaysOnDelta: this.registry.measureAlwaysOnChars(materialized) - baselineAlwaysOn,
                validation
            });
        }

        const llmProposalCount = validated.filter(v => v.proposalSource === PROPOSAL_SOURCES.LLM).length;
        const heuristicProposalCount = validated.filter(v => v.proposalSource !== PROPOSAL_SOURCES.LLM).length;

        return {
            domain,
            signatures: allSignatures,
            priorLessonsCount: priorLessons.length,
            recurringPatterns,
            llmUsed: llmProposalCount > 0,
            llmAttempted: Boolean(this.llmProposer),
            llmProposalCount,
            heuristicProposalCount,
            llmProposerModel,
            llmProposerLatencyMs,
            llmProposerError,
            llmTokensSpent,
            candidates: validated,
            rejectedProposals: rejected
        };
    }
}

module.exports = {
    HarnessProposer,
    PROPOSAL_SOURCES,
    HARNESS_OPTIMIZATION_DOMAINS,
    createDynamicLlmProposer,
    assessOptimizationComplexity,
    parseLlmProposalJson,
    stripAnswerLeakage,
    classifyFailureSignatures,
    validateProposalContract
};
