/**
 * core/harness/RecursiveHarnessOptimizer.js
 * Full Two-Level Recursive Self-Improvement Engine inspired by Google Research Harness² (arXiv:2610.14224):
 *
 * 1. Real DynamicLLMProposer Integration:
 *    - Connects ModelRouter + live callModelFn (auto-bound via bindOrchestrator(orchestrator)).
 *    - Passes rich sanitized execution diagnostics (NEVER answer keys / rubrics / hidden tests).
 *    - Strictly tracks proposal provenance (`proposalSource: 'LLM' | 'HEURISTIC'`).
 *    - Keeps deterministic heuristic fallback ONLY when LLM is unavailable.
 *    - NEVER reports heuristic-only fallback as LLM-based self-improvement (`llmSelfImprovementVerified`).
 *
 * 2. Task-Level Recursion:
 *    OBSERVE -> PROPOSE -> PROBE -> CONTRAST -> COMPOSE -> EVALUATE -> ADOPT / REJECT
 *    - Sequential, Parallel, and Adaptive Hybrid candidate exploration
 *    - Adaptive recursion depth + early stopping + recursive budget controls
 *    - Identical-output anti-gaming guard (identical outputs NEVER count as meaningful improvement)
 *    - Pareto-aware adoption (quality, verified rate, zero regression, bounded token/latency ratios)
 *    - Rejected/failed experiments ledger + automatic post-adoption rollback
 *
 * 3. Harness-Level Recursion:
 *    PERSIST LESSONS -> RETRIEVE -> APPLY -> VALIDATE TRANSFER -> UPDATE MEMORY (PROMOTE / DEMOTE)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteJson, readJsonSafe } = require('./HarnessLifecycle');
const { HarnessRegistry } = require('./HarnessRegistry');
const { HarnessProposer, PROPOSAL_SOURCES, createDynamicLlmProposer, stripAnswerLeakage } = require('./HarnessProposer');
const { HarnessEvaluator } = require('./HarnessEvaluator');
const { HarnessComposer } = require('./HarnessComposer');

const EXPLORATION_MODES = Object.freeze({
    SEQUENTIAL: 'SEQUENTIAL',
    PARALLEL: 'PARALLEL',
    ADAPTIVE_HYBRID: 'ADAPTIVE_HYBRID'
});

const LESSON_STATES = Object.freeze({
    CANDIDATE_LESSON: 'CANDIDATE_LESSON',
    VALIDATED_TRANSFER: 'VALIDATED_TRANSFER',
    DEMOTED_NO_TRANSFER: 'DEMOTED_NO_TRANSFER'
});

function round4(n) {
    return Math.round((Number(n) || 0) * 10000) / 10000;
}

function normalizeOutputForComparison(text = '') {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function hashOutputText(text = '') {
    const norm = normalizeOutputForComparison(text);
    if (!norm) return null;
    return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

/**
 * Behavioral Contrast Engine comparing Candidate Trace vs Baseline Trace even without ground truth.
 * Epistemic rule: strictly SUPPORTING_BEHAVIORAL_CONTRAST_ONLY, NEVER factual correctness proof!
 */
function computeBehavioralContrast(baselineTrace = {}, candidateTrace = {}) {
    const baseTools = Array.isArray(baselineTrace.toolsUsed) ? baselineTrace.toolsUsed : [];
    const candTools = Array.isArray(candidateTrace.toolsUsed) ? candidateTrace.toolsUsed : [];
    const baseUnique = new Set(baseTools);
    const candUnique = new Set(candTools);

    const addedTools = [...candUnique].filter(t => !baseUnique.has(t));
    const removedTools = [...baseUnique].filter(t => !candUnique.has(t));
    const baseErrors = Number(baselineTrace.errorCount ?? (Array.isArray(baselineTrace.errors) ? baselineTrace.errors.length : 0));
    const candErrors = Number(candidateTrace.errorCount ?? (Array.isArray(candidateTrace.errors) ? candidateTrace.errors.length : 0));
    const baseRecoveries = Number(baselineTrace.recoveryCount || 0);
    const candRecoveries = Number(candidateTrace.recoveryCount || 0);
    const baseVerify = Number(baselineTrace.verificationAttempts ?? (baselineTrace.evidenceVerified ? 1 : 0));
    const candVerify = Number(candidateTrace.verificationAttempts ?? (candidateTrace.evidenceVerified ? 1 : 0));
    const baseTokens = Number(baselineTrace.tokens || 0);
    const candTokens = Number(candidateTrace.tokens || 0);
    const baseLatency = Number(baselineTrace.latencyMs || 0);
    const candLatency = Number(candidateTrace.latencyMs || 0);

    const baseOutHash = baselineTrace.outputHash || hashOutputText(baselineTrace.outputText || baselineTrace.output || '');
    const candOutHash = candidateTrace.outputHash || hashOutputText(candidateTrace.outputText || candidateTrace.output || '');
    const outputIdentical = Boolean(baseOutHash && candOutHash && baseOutHash === candOutHash);

    const sequenceChanged = baseTools.join('->') !== candTools.join('->');
    const errorDelta = candErrors - baseErrors;
    const verificationDelta = candVerify - baseVerify;
    const stepDelta = candTools.length - baseTools.length;
    const tokenRatio = baseTokens > 0 ? round4(candTokens / baseTokens) : 1.0;

    let efficiencySignal = 0;
    if (candErrors < baseErrors) efficiencySignal += 0.30;
    if (candVerify > baseVerify) efficiencySignal += 0.35;
    if (candRecoveries > baseRecoveries && candErrors <= baseErrors) efficiencySignal += 0.15;
    if (candTools.length > 0 && candTools.length < baseTools.length && candErrors <= baseErrors && candVerify >= baseVerify) {
        efficiencySignal += 0.20;
    } else if (candTools.length > baseTools.length + 3 && candVerify <= baseVerify && candErrors >= baseErrors) {
        efficiencySignal -= 0.25;
    }
    if (tokenRatio <= 0.90 && candVerify >= baseVerify) efficiencySignal += 0.15;
    if (tokenRatio > 1.35) efficiencySignal -= 0.20;

    const behavioralScoreDelta = round4(Math.max(-1, Math.min(1, efficiencySignal)));

    return {
        evidenceClass: 'SUPPORTING_BEHAVIORAL_CONTRAST_ONLY',
        provesFactualCorrectness: false,
        outputIdentical,
        toolDiff: { addedTools, removedTools, sequenceChanged, baselineStepCount: baseTools.length, candidateStepCount: candTools.length, stepDelta },
        errorAndRecoveryDiff: { baselineErrors: baseErrors, candidateErrors: candErrors, errorDelta, baselineRecoveries: baseRecoveries, candidateRecoveries: candRecoveries },
        verificationDiff: { baselineVerificationAttempts: baseVerify, candidateVerificationAttempts: candVerify, verificationDelta },
        resourceDiff: { baselineTokens: baseTokens, candidateTokens: candTokens, tokenRatio, baselineLatencyMs: baseLatency, candidateLatencyMs: candLatency },
        behavioralScoreDelta,
        summary: behavioralScoreDelta > 0.05
            ? `Improved execution behavior (+${behavioralScoreDelta}; errDelta=${errorDelta}, verDelta=${verificationDelta}, tokenRatio=${tokenRatio})`
            : (behavioralScoreDelta < -0.05
                ? `Degraded/bloated behavior (${behavioralScoreDelta}; stepDelta=${stepDelta}, tokenRatio=${tokenRatio})`
                : 'Behaviorally neutral')
    };
}

/**
 * Pareto-aware candidate adoption gate.
 * Rejects candidates with regressions, identical outputs, or excessive token/latency inflation.
 */
function evaluateParetoAdoption({
    incumbentEval,
    candidateEval,
    regressions = 0,
    identicalOutputRate = 0,
    maxTokenRatio = 1.45,
    maxLatencyRatio = 1.65,
    minCompositeGain = 0.01
} = {}) {
    const compositeDelta = round4((candidateEval?.compositeScore || 0) - (incumbentEval?.compositeScore || 0));
    const verifiedDelta = round4((candidateEval?.verifiedRate || 0) - (incumbentEval?.verifiedRate || 0));

    // Compute token & latency ratios strictly on paired non-zero tasks so an infra failure (tokens=0) in baseline
    // never falsely inflates tokenRatio when the candidate actually completes the task!
    let baseTokSum = 0, candTokSum = 0, baseLatSum = 0, candLatSum = 0, pairedCount = 0;
    const baseRows = Array.isArray(incumbentEval?.rows) ? incumbentEval.rows : [];
    const candRows = Array.isArray(candidateEval?.rows) ? candidateEval.rows : [];
    for (let i = 0; i < Math.min(baseRows.length, candRows.length); i++) {
        if ((baseRows[i]?.tokens || 0) > 0 && (candRows[i]?.tokens || 0) > 0) {
            baseTokSum += baseRows[i].tokens;
            candTokSum += candRows[i].tokens;
            baseLatSum += baseRows[i].latencyMs || 0;
            candLatSum += candRows[i].latencyMs || 0;
            pairedCount++;
        }
    }
    const tokenRatio = pairedCount > 0 && baseTokSum > 0
        ? round4(candTokSum / baseTokSum)
        : ((incumbentEval?.avgTokens || 0) > 0 ? round4((candidateEval?.avgTokens || 0) / incumbentEval.avgTokens) : 1.0);
    const latencyRatio = pairedCount > 0 && baseLatSum > 0
        ? round4(candLatSum / baseLatSum)
        : ((incumbentEval?.avgLatencyMs || 0) > 0 ? round4((candidateEval?.avgLatencyMs || 0) / incumbentEval.avgLatencyMs) : 1.0);

    if (regressions > 0) {
        return { accepted: false, reason: `regression_detected (${regressions} previously passing tasks regressed)`, compositeDelta, verifiedDelta, tokenRatio, latencyRatio };
    }
    if (identicalOutputRate >= 0.999) {
        return { accepted: false, reason: 'identical_outputs_no_meaningful_change', compositeDelta, verifiedDelta, tokenRatio, latencyRatio };
    }
    if (tokenRatio > maxTokenRatio && compositeDelta < 0.08) {
        return { accepted: false, reason: `pareto_dominated_by_token_cost (tokenRatio=${tokenRatio} > ${maxTokenRatio})`, compositeDelta, verifiedDelta, tokenRatio, latencyRatio };
    }
    if (latencyRatio > maxLatencyRatio && compositeDelta < 0.08) {
        return { accepted: false, reason: `pareto_dominated_by_latency (latencyRatio=${latencyRatio} > ${maxLatencyRatio})`, compositeDelta, verifiedDelta, tokenRatio, latencyRatio };
    }
    const qualityImproved = compositeDelta >= minCompositeGain || verifiedDelta > 0;
    const efficiencyParetoWin = compositeDelta >= 0 && verifiedDelta >= 0 && tokenRatio <= 0.85 && identicalOutputRate < 0.999;
    if (!qualityImproved && !efficiencyParetoWin) {
        return { accepted: false, reason: `no_pareto_improvement (compositeDelta=${compositeDelta}, verifiedDelta=${verifiedDelta}, tokenRatio=${tokenRatio})`, compositeDelta, verifiedDelta, tokenRatio, latencyRatio };
    }
    return {
        accepted: true,
        reason: qualityImproved ? 'pareto_quality_improvement' : 'pareto_efficiency_improvement',
        compositeDelta,
        verifiedDelta,
        tokenRatio,
        latencyRatio
    };
}

/**
 * Compile active HarnessRegistry components into a clean, concise execution directive
 * so LLM probe executions genuinely reflect Harness edits (systemPrompts, toolGuidance, guardrails, skills).
 */
function buildHarnessPromptOverlay(harnessSnap = {}) {
    const comp = harnessSnap?.components || {};
    const lines = [];
    if (comp.systemPrompts?.adaptiveDirective) {
        lines.push(`HARNESS DIRECTIVE: ${String(comp.systemPrompts.adaptiveDirective).trim()}`);
    }
    const rules = Array.isArray(comp.guardrails?.rules) ? comp.guardrails.rules.slice(-4) : [];
    if (rules.length > 0) {
        lines.push('VERIFICATION GUARDRAILS:\n' + rules.map(r => `- ${r}`).join('\n'));
    }
    const hints = Array.isArray(comp.toolGuidance?.hints) ? comp.toolGuidance.hints.slice(-4) : [];
    if (hints.length > 0) {
        lines.push('EXECUTION GUIDANCE:\n' + hints.map(h => `- ${h}`).join('\n'));
    }
    const skillObjs = comp.skills && typeof comp.skills === 'object' ? Object.values(comp.skills).slice(-2) : [];
    for (const sk of skillObjs) {
        if (sk && (sk.description || sk.instructions)) {
            lines.push(`DOMAIN SKILL (${sk.name || 'skill'}): ${String(sk.instructions || sk.description).slice(0, 320)}`);
        }
    }
    return lines.join('\n\n').slice(0, 2400);
}

class RecursiveHarnessOptimizer {
    constructor(options = {}) {
        this.baseDir = path.resolve(options.baseDir || process.cwd());
        this.registry = options.registry || new HarnessRegistry(this.baseDir);
        this.modelRouter = options.modelRouter || null;
        this.tokenBudgetManager = options.tokenBudgetManager || null;
        this.proposer = options.proposer || new HarnessProposer({
            registry: this.registry,
            llmProposer: options.llmProposer || null,
            modelRouter: this.modelRouter,
            callModelFn: options.callModelFn || null,
            tokenBudgetManager: this.tokenBudgetManager,
            poolKeys: options.poolKeys || []
        });
        this.evaluator = options.evaluator || new HarnessEvaluator();
        this.composer = options.composer || new HarnessComposer({ registry: this.registry, evaluator: this.evaluator });
        this.lessonsPath = path.join(this.baseDir, 'memory', 'harness', 'recursive_lessons.json');
        this.historyPath = path.join(this.baseDir, 'memory', 'harness', 'recursive_runs.json');
        this.estimatedCostPer1MTokens = Number(options.estimatedCostPer1MTokens || 0.12);
        this.pinnedProposerModel = options.pinnedProposerModel || null;

        if (options.orchestrator) {
            this.bindOrchestrator(options.orchestrator);
        }
    }

    /**
     * Wire live AgentOrchestrator (ModelRouter + _callModelApi) into DynamicLLMProposer.
     */
    bindOrchestrator(orchestrator, { pinnedModel = null } = {}) {
        if (!orchestrator) return this;
        this.orchestrator = orchestrator;
        if (pinnedModel) this.pinnedProposerModel = pinnedModel;
        if (orchestrator.modelRouter) {
            this.modelRouter = orchestrator.modelRouter;
            this.proposer.modelRouter = orchestrator.modelRouter;
        }
        if (typeof orchestrator._callModelApi === 'function') {
            this.proposer.llmProposer = createDynamicLlmProposer({
                modelRouter: this.modelRouter,
                tokenBudgetManager: this.tokenBudgetManager || orchestrator.harnessOptimizer?.tokenBudgetManager || null,
                poolKeys: orchestrator.apiKeys || [],
                callModelFn: async ({ model, prompt, temperature, maxOutputTokens }) => {
                    const body = {
                        contents: [{ role: 'user', parts: [{ text: prompt }] }],
                        generationConfig: {
                            temperature: temperature ?? 0.25,
                            maxOutputTokens: maxOutputTokens || 2048
                        }
                    };
                    const candidates = Array.from(new Set([
                        this.pinnedProposerModel,
                        model,
                        orchestrator.defaultModel,
                        'gemini-3.5-flash-lite',
                        'gemini-3.5-flash',
                        'gemini-3.1-flash-lite'
                    ].filter(Boolean)));
                    for (const m of candidates) {
                        for (let attempt = 0; attempt < 4; attempt++) {
                            const res = await orchestrator._callModelApi({
                                modelName: m,
                                requestBody: body,
                                timeoutMs: 40000,
                                maxApiRetries: 3
                            });
                            if (res && res.ok) {
                                const data = await res.json();
                                const parts = data?.candidates?.[0]?.content?.parts || [];
                                const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('\n').trim()
                                    || parts.filter(p => p.text).map(p => p.text).join('\n').trim();
                                const usage = orchestrator._extractTokensFromResponseData
                                    ? orchestrator._extractTokensFromResponseData(data, body, text)
                                    : { totalTokens: data?.usageMetadata?.totalTokenCount || 0 };
                                return { text, tokenUsage: usage, modelUsed: m };
                            }
                            if (res && (res.status === 429 || res.status === 503)) {
                                if (typeof orchestrator.rotateApiKey === 'function') orchestrator.rotateApiKey();
                                await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
                                continue;
                            }
                            break;
                        }
                    }
                    throw new Error('All configured LLM proposer model candidates failed or returned non-OK status');
                }
            });
        }
        return this;
    }

    // =========================================================================
    // HARNESS-LEVEL RECURSION: PERSIST -> RETRIEVE -> APPLY -> VALIDATE TRANSFER -> UPDATE MEMORY
    // =========================================================================
    _readLessons() {
        const d = readJsonSafe(this.lessonsPath, { lessons: [] });
        return Array.isArray(d?.lessons) ? d.lessons : [];
    }

    _writeLessons(lessons) {
        fs.mkdirSync(path.dirname(this.lessonsPath), { recursive: true });
        atomicWriteJson(this.lessonsPath, { updatedAt: new Date().toISOString(), lessons: lessons.slice(-250) });
    }

    persistLesson(lesson) {
        const lessons = this._readLessons();
        const entry = {
            lessonId: lesson.lessonId || `les_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            status: lesson.overfitted ? LESSON_STATES.DEMOTED_NO_TRANSFER : (lesson.status || LESSON_STATES.CANDIDATE_LESSON),
            confidence: Number(lesson.confidence ?? (lesson.overfitted ? 0.15 : 0.65)),
            validatedTransferDomains: Array.isArray(lesson.validatedTransferDomains) ? lesson.validatedTransferDomains : [],
            transferHistory: [],
            savedAt: new Date().toISOString(),
            ...lesson
        };
        lessons.push(entry);
        this._writeLessons(lessons);
        return entry;
    }

    _saveLesson(lesson) {
        return this.persistLesson(lesson);
    }

    /**
     * RETRIEVE persistent cross-run lessons strictly matching domain applicability (never returns demoted/overfitted lessons).
     */
    getApplicableLessons(domain = 'general', { includeCrossDomainValidated = true } = {}) {
        return this._readLessons()
            .filter(l => {
                if (l.rejected || l.overfitted || l.status === LESSON_STATES.DEMOTED_NO_TRANSFER) return false;
                if (l.domain === domain || l.scope === 'general') return true;
                if (includeCrossDomainValidated && Array.isArray(l.validatedTransferDomains) && l.validatedTransferDomains.includes(domain)) {
                    return true;
                }
                return false;
            })
            .sort((a, b) => (Number(b.confidence || 0) - Number(a.confidence || 0)));
    }

    /**
     * VALIDATE TRANSFER -> UPDATE MEMORY: promote lessons that transfer cleanly to unseen domains; demote/quarantine if regressed.
     */
    validateLessonTransfer({ lessonId, targetDomain, transferGain = 0, regressions = 0, evidenceNote = '' } = {}) {
        const lessons = this._readLessons();
        const idx = lessons.findIndex(l => l.lessonId === lessonId);
        if (idx === -1) return null;

        const target = lessons[idx];
        const passed = regressions === 0 && transferGain >= 0;
        target.transferHistory = [
            ...(Array.isArray(target.transferHistory) ? target.transferHistory : []),
            { targetDomain, transferGain: round4(transferGain), regressions, passed, evidenceNote, at: new Date().toISOString() }
        ];

        if (passed && transferGain > 0) {
            target.status = LESSON_STATES.VALIDATED_TRANSFER;
            target.confidence = round4(Math.min(0.98, Number(target.confidence || 0.65) + 0.15));
            const doms = new Set(Array.isArray(target.validatedTransferDomains) ? target.validatedTransferDomains : []);
            if (targetDomain) doms.add(targetDomain);
            target.validatedTransferDomains = Array.from(doms);
            target.overfitted = false;
        } else if (regressions > 0 || transferGain < -0.02) {
            target.status = LESSON_STATES.DEMOTED_NO_TRANSFER;
            target.confidence = round4(Math.max(0.05, Number(target.confidence || 0.65) - 0.35));
            target.overfitted = true;
        }
        target.updatedAt = new Date().toISOString();
        lessons[idx] = target;
        this._writeLessons(lessons);
        return target;
    }

    _saveRunRecord(record) {
        const prev = readJsonSafe(this.historyPath, { runs: [] });
        const runs = Array.isArray(prev?.runs) ? prev.runs : [];
        runs.push(record);
        fs.mkdirSync(path.dirname(this.historyPath), { recursive: true });
        atomicWriteJson(this.historyPath, { updatedAt: new Date().toISOString(), runs: runs.slice(-100) });
    }

    rollbackToVersion(targetVersionId = null, reason = 'Post-adoption regression detected') {
        return this.registry.rollback(targetVersionId, reason);
    }

    // =========================================================================
    // TASK-LEVEL + HARNESS-LEVEL FULL RECURSIVE OPTIMIZATION LOOP
    // =========================================================================
    async runRecursiveOptimization({
        domain = 'general',
        evalTasks = [],
        validationTasks = [],
        crossDomainCheckTasks = [],
        probeExecutor,
        explorationMode = EXPLORATION_MODES.ADAPTIVE_HYBRID,
        budgets = {},
        paretoConfig = {},
        heuristicFallbackOnlyWhenLlmUnavailable = true,
        requireHumanApproval = false,
        humanApproved = false
    } = {}) {
        if (typeof probeExecutor !== 'function') {
            throw new Error('RecursiveHarnessOptimizer requires a real probeExecutor(harnessSnapshot, task)');
        }
        if (!Array.isArray(evalTasks) || evalTasks.length < 2) {
            return {
                adopted: false,
                llmSelfImprovementVerified: false,
                reason: 'insufficient_eval_tasks (require >= 2 tasks to prevent single-task overfitting)',
                roundsExecuted: 0
            };
        }

        const runId = `rec_opt_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
        const startMs = Date.now();
        const maxRecursionDepth = Math.max(1, Math.min(5, Number(budgets.maxRecursionDepth || 3)));
        const minRoundsBeforeEarlyStop = Math.max(1, Math.min(maxRecursionDepth, Number(budgets.minRounds || 1)));
        const maxCandidatesPerRound = Math.max(1, Math.min(5, Number(budgets.maxCandidates || 3)));
        const maxApiCalls = Number(budgets.maxApiCalls || 80);
        const maxTokens = Number(budgets.maxTokens || 500000);
        const maxCostUsd = Number(budgets.maxCostUsd || 0.35);
        const maxLatencyMs = Number(budgets.maxLatencyMs || 300000);
        const minGainToContinue = Number(budgets.earlyStopMinGain ?? 0.01);
        const maxTokenRatio = Number(paretoConfig.maxTokenRatio || 1.45);
        const maxLatencyRatio = Number(paretoConfig.maxLatencyRatio || 1.65);

        let apiCallsUsed = 0;
        let tokensUsed = 0;
        let proposerTokensUsed = 0;
        let earlyStoppedReason = null;

        const budgetExceeded = () => {
            const estCost = ((tokensUsed + proposerTokensUsed) / 1e6) * this.estimatedCostPer1MTokens;
            if (apiCallsUsed >= maxApiCalls) return 'max_api_calls_reached';
            if ((tokensUsed + proposerTokensUsed) >= maxTokens) return 'max_tokens_reached';
            if (estCost >= maxCostUsd) return 'max_cost_reached';
            if ((Date.now() - startMs) >= maxLatencyMs) return 'max_latency_reached';
            return null;
        };

        const evaluateHarness = async (harnessSnap, tasks, label) => {
            const rows = [];
            for (const t of tasks) {
                const bStop = budgetExceeded();
                if (bStop) {
                    earlyStoppedReason = bStop;
                    break;
                }
                apiCallsUsed++;
                const t0 = Date.now();
                const r = await probeExecutor(harnessSnap, t, { label, runId, harnessOverlay: buildHarnessPromptOverlay(harnessSnap) });
                const tok = Number(r?.tokens || 0);
                tokensUsed += tok;
                const rawOutput = String(r?.outputText || r?.output || '');
                rows.push({
                    taskId: t.id,
                    domain: t.domain || domain,
                    taskPromptExcerpt: String(t.prompt || '').slice(0, 220),
                    passed: Boolean(r?.passed),
                    taskScore: typeof r?.taskScore === 'number' ? round4(r.taskScore) : (r?.passed ? 1 : 0),
                    evidenceVerified: Boolean(r?.evidenceVerified),
                    evidenceScore: typeof r?.evidenceScore === 'number' ? round4(r.evidenceScore) : 0,
                    toolsUsed: Array.isArray(r?.toolsUsed) ? r.toolsUsed : [],
                    errorCount: Number(r?.errorCount ?? (Array.isArray(r?.errors) ? r.errors.length : 0)),
                    errors: Array.isArray(r?.errors) ? r.errors.slice(0, 3) : [],
                    failureDiagnostics: r?.failureDiagnostics ? String(r.failureDiagnostics).slice(0, 280) : null,
                    recoveryCount: Number(r?.recoveryCount || 0),
                    verificationAttempts: Number(r?.verificationAttempts ?? (r?.evidenceVerified ? 1 : 0)),
                    outputExcerpt: rawOutput.slice(0, 320),
                    outputHash: hashOutputText(rawOutput),
                    tokens: tok,
                    latencyMs: Number(r?.latencyMs ?? (Date.now() - t0))
                });
            }
            const n = rows.length;
            const passRate = n > 0 ? round4(rows.filter(x => x.passed).length / n) : 0;
            const meanTaskScore = n > 0 ? round4(rows.reduce((s, x) => s + x.taskScore, 0) / n) : 0;
            const verifiedRate = n > 0 ? round4(rows.filter(x => x.passed && x.evidenceVerified).length / n) : 0;
            const avgEvidence = n > 0 ? round4(rows.reduce((s, x) => s + x.evidenceScore, 0) / n) : 0;
            const avgTokens = n > 0 ? Math.round(rows.reduce((s, x) => s + x.tokens, 0) / n) : 0;
            const avgLatencyMs = n > 0 ? Math.round(rows.reduce((s, x) => s + x.latencyMs, 0) / n) : 0;
            const compositeScore = round4(meanTaskScore * 0.45 + verifiedRate * 0.35 + avgEvidence * 0.20);
            return { label, count: n, passRate, meanTaskScore, verifiedRate, avgEvidence, avgTokens, avgLatencyMs, compositeScore, rows };
        };

        // 0. Baseline Observation
        const initialActive = this.registry.getActiveSnapshot();
        let incumbentSnap = initialActive;
        let incumbentEval = await evaluateHarness(incumbentSnap, evalTasks, 'baseline');
        const initialBaselineEval = incumbentEval;

        const roundReports = [];
        const allCandidateRecords = [];
        const rejectedExperiments = [];
        const llmProposalLog = [];
        let bestCandidateOverall = null;
        let roundsExecuted = 0;
        let totalLlmProposals = 0;
        let totalHeuristicProposals = 0;
        let priorRoundFeedback = null;

        for (let round = 1; round <= maxRecursionDepth; round++) {
            const bStop = budgetExceeded();
            if (bStop) {
                earlyStoppedReason = bStop;
                break;
            }
            roundsExecuted++;

            // 1. OBSERVE -> PROPOSE (Real DynamicLLMProposer + sanitized traces + prior lessons + prior round feedback)
            const priorLessons = this.getApplicableLessons(domain);
            const sanitizedTraces = stripAnswerLeakage(incumbentEval.rows.map(r => ({
                taskId: r.taskId,
                domain: r.domain || domain,
                passed: r.passed,
                evidenceVerified: r.evidenceVerified,
                qualityScore: Math.round(r.taskScore * 100),
                tokensUsed: r.tokens,
                tokenBudget: 18000,
                latencyMs: r.latencyMs,
                latencyBudgetMs: 25000,
                toolCalls: r.toolsUsed.map(n => ({ name: n })),
                verification: { verified: r.evidenceVerified },
                errors: r.errors.length > 0 ? r.errors : (r.errorCount > 0 ? ['runtime_error'] : []),
                failureDiagnostics: r.failureDiagnostics,
                taskPromptExcerpt: r.taskPromptExcerpt,
                output: r.outputExcerpt
            })));

            const propRes = await this.proposer.propose({
                traces: sanitizedTraces,
                domain,
                maxCandidates: maxCandidatesPerRound,
                priorLessons,
                priorRoundFeedback
            }, {
                baselineSnapshot: incumbentSnap,
                maxCandidates: maxCandidatesPerRound,
                heuristicFallbackOnlyWhenLlmUnavailable: Boolean(heuristicFallbackOnlyWhenLlmUnavailable && this.proposer.llmProposer)
            });

            proposerTokensUsed += Number(propRes.llmTokensSpent || 0);
            totalLlmProposals += Number(propRes.llmProposalCount || 0);
            totalHeuristicProposals += Number(propRes.heuristicProposalCount || 0);

            if (propRes.llmAttempted) {
                llmProposalLog.push({
                    round,
                    llmUsed: Boolean(propRes.llmUsed),
                    model: propRes.llmProposerModel || null,
                    tokensSpent: Number(propRes.llmTokensSpent || 0),
                    latencyMs: Number(propRes.llmProposerLatencyMs || 0),
                    llmProposalCount: Number(propRes.llmProposalCount || 0),
                    heuristicProposalCount: Number(propRes.heuristicProposalCount || 0),
                    error: propRes.llmProposerError || null,
                    proposals: (propRes.candidates || []).map(c => ({
                        candidateId: c.candidateId,
                        proposalSource: c.proposalSource,
                        rootCauseAnalysis: c.rootCauseAnalysis,
                        modifiedComponents: c.diff?.modified || Object.keys(c.edits || {})
                    }))
                });
            }

            for (const rejProp of (propRes.rejectedProposals || [])) {
                rejectedExperiments.push({
                    round,
                    stage: 'PROPOSAL_VALIDATION',
                    candidateId: rejProp.id || 'unknown',
                    proposalSource: 'UNKNOWN',
                    reason: (rejProp.errors || ['invalid_proposal']).join(' | ')
                });
            }

            const candidates = (propRes.candidates || []).slice(0, maxCandidatesPerRound);
            if (candidates.length === 0) {
                earlyStoppedReason = 'no_valid_candidates_generated';
                break;
            }

            // 2. PROBE + CONTRAST (Sequential / Parallel / Adaptive Hybrid)
            const evalOneCandidate = async (cand) => {
                const candSnap = { ...incumbentSnap, version: `${incumbentSnap.version}-r${round}-${cand.candidateId}`, components: cand.components };
                const candEval = await evaluateHarness(candSnap, evalTasks, `r${round}_${cand.candidateId}`);

                const contrasts = candEval.rows.map((cr, idx) => computeBehavioralContrast(incumbentEval.rows[idx] || {}, cr));
                const meanBehavioralDelta = contrasts.length > 0
                    ? round4(contrasts.reduce((s, c) => s + c.behavioralScoreDelta, 0) / contrasts.length)
                    : 0;
                const comparableHashRows = contrasts.filter((_, idx) => Boolean(incumbentEval.rows[idx]?.outputHash && candEval.rows[idx]?.outputHash));
                const identicalOutputRate = comparableHashRows.length > 0
                    ? round4(comparableHashRows.filter(c => c.outputIdentical).length / comparableHashRows.length)
                    : 0;

                // Strict zero-regression check vs incumbent
                let regressions = 0;
                for (let i = 0; i < candEval.rows.length; i++) {
                    const bRow = incumbentEval.rows[i];
                    const cRow = candEval.rows[i];
                    if (bRow && bRow.passed && (!cRow.passed || (bRow.evidenceVerified && !cRow.evidenceVerified))) {
                        regressions++;
                    }
                }

                const pareto = evaluateParetoAdoption({
                    incumbentEval,
                    candidateEval: candEval,
                    regressions,
                    identicalOutputRate,
                    maxTokenRatio,
                    maxLatencyRatio,
                    minCompositeGain: minGainToContinue
                });

                const estCandCostUsd = Math.max(1e-6, (candEval.avgTokens / 1e6) * this.estimatedCostPer1MTokens);
                const verifiedGainPerDollar = round4(pareto.verifiedDelta / estCandCostUsd);

                const record = {
                    round,
                    candidateId: cand.candidateId,
                    proposalSource: cand.proposalSource || (cand.source === 'dynamic_llm' ? PROPOSAL_SOURCES.LLM : PROPOSAL_SOURCES.HEURISTIC),
                    proposerModel: cand.proposerModel || null,
                    parentVersion: incumbentSnap.version,
                    modifiedComponents: cand.diff?.modified || Object.keys(cand.edits || {}),
                    hypothesis: cand.rationale,
                    rootCauseAnalysis: cand.rootCauseAnalysis || null,
                    expectedImprovement: cand.expectedMetrics,
                    experimentDesign: { explorationMode, evalTaskCount: evalTasks.length },
                    behavioralContrast: { meanBehavioralDelta, identicalOutputRate, perTask: contrasts },
                    taskResults: candEval,
                    verifiedDelta: pareto.verifiedDelta,
                    compositeDelta: pareto.compositeDelta,
                    tokenRatio: pareto.tokenRatio,
                    latencyRatio: pareto.latencyRatio,
                    paretoDecision: pareto,
                    verifiedGainPerDollar,
                    regressions,
                    candidate: cand,
                    snapshot: candSnap
                };
                allCandidateRecords.push(record);
                if (!pareto.accepted) {
                    rejectedExperiments.push({
                        round,
                        stage: 'PARETO_PROBE_GATE',
                        candidateId: record.candidateId,
                        proposalSource: record.proposalSource,
                        compositeDelta: record.compositeDelta,
                        verifiedDelta: record.verifiedDelta,
                        regressions: record.regressions,
                        identicalOutputRate,
                        reason: pareto.reason
                    });
                }
                return record;
            };

            let roundCandRecords = [];
            const useParallel = explorationMode === EXPLORATION_MODES.PARALLEL
                || (explorationMode === EXPLORATION_MODES.ADAPTIVE_HYBRID && round === 1 && candidates.length >= 2);
            if (useParallel) {
                roundCandRecords = await Promise.all(candidates.map(evalOneCandidate));
            } else {
                for (const cand of candidates) {
                    if (budgetExceeded()) break;
                    roundCandRecords.push(await evalOneCandidate(cand));
                }
            }

            // 3. COMPOSE promising non-regressing Pareto-accepted candidates if >= 2 improved
            const winners = roundCandRecords
                .filter(r => r.paretoDecision.accepted)
                .sort((a, b) => (b.compositeDelta - a.compositeDelta) || (b.verifiedGainPerDollar - a.verifiedGainPerDollar));

            let roundChampion = winners[0] || null;
            if (winners.length >= 2 && !budgetExceeded()) {
                try {
                    const comp = this.composer.compose({
                        baselineComponents: incumbentSnap.components,
                        evaluatedCandidates: winners.slice(0, 2).map(w => ({
                            candidate: w.candidate,
                            metrics: { weightedScore: w.taskResults.compositeScore * 100, tokens: w.taskResults.avgTokens }
                        }))
                    });
                    if (comp?.composedComponents) {
                        const compSnap = { ...incumbentSnap, version: `${incumbentSnap.version}-r${round}-composed`, components: comp.composedComponents };
                        const compEval = await evaluateHarness(compSnap, evalTasks, `r${round}_composed`);
                        let compReg = 0;
                        for (let i = 0; i < compEval.rows.length; i++) {
                            if (incumbentEval.rows[i]?.passed && !compEval.rows[i]?.passed) compReg++;
                        }
                        const compPareto = evaluateParetoAdoption({
                            incumbentEval,
                            candidateEval: compEval,
                            regressions: compReg,
                            identicalOutputRate: 0,
                            maxTokenRatio,
                            maxLatencyRatio,
                            minCompositeGain: minGainToContinue
                        });
                        const composedIncludesLlm = winners.slice(0, 2).some(w => w.proposalSource === PROPOSAL_SOURCES.LLM);
                        if (compPareto.accepted && compPareto.compositeDelta >= roundChampion.compositeDelta) {
                            roundChampion = {
                                round,
                                candidateId: `composed_r${round}`,
                                proposalSource: composedIncludesLlm ? PROPOSAL_SOURCES.LLM : PROPOSAL_SOURCES.HEURISTIC,
                                proposerModel: winners.find(w => w.proposerModel)?.proposerModel || null,
                                parentVersion: incumbentSnap.version,
                                modifiedComponents: comp.appliedIds || ['composed'],
                                hypothesis: 'Composed top Pareto-accepted non-regressing candidates',
                                behavioralContrast: { meanBehavioralDelta: 0, identicalOutputRate: 0, perTask: [] },
                                taskResults: compEval,
                                verifiedDelta: compPareto.verifiedDelta,
                                compositeDelta: compPareto.compositeDelta,
                                tokenRatio: compPareto.tokenRatio,
                                latencyRatio: compPareto.latencyRatio,
                                paretoDecision: compPareto,
                                regressions: compReg,
                                candidate: { candidateId: `composed_r${round}`, edits: {}, components: comp.composedComponents, rationale: 'Multi-candidate composition' },
                                snapshot: compSnap
                            };
                        } else {
                            rejectedExperiments.push({
                                round,
                                stage: 'COMPOSE_GATE',
                                candidateId: `composed_r${round}`,
                                proposalSource: composedIncludesLlm ? PROPOSAL_SOURCES.LLM : PROPOSAL_SOURCES.HEURISTIC,
                                compositeDelta: compPareto.compositeDelta,
                                regressions: compReg,
                                reason: compPareto.accepted ? 'underperformed_single_champion' : compPareto.reason
                            });
                        }
                    }
                } catch (_) {}
            }

            roundReports.push({
                round,
                explorationModeUsed: useParallel ? EXPLORATION_MODES.PARALLEL : EXPLORATION_MODES.SEQUENTIAL,
                llmProposalsInRound: Number(propRes.llmProposalCount || 0),
                heuristicProposalsInRound: Number(propRes.heuristicProposalCount || 0),
                candidatesTested: roundCandRecords.length,
                championId: roundChampion?.candidateId || null,
                championProposalSource: roundChampion?.proposalSource || null,
                championCompositeDelta: roundChampion?.compositeDelta || 0,
                championVerifiedDelta: roundChampion?.verifiedDelta || 0
            });

            // Feed behavioral contrast & rejection feedback into the next recursion round!
            priorRoundFeedback = {
                previousRound: round,
                championSelected: roundChampion ? roundChampion.candidateId : null,
                championCompositeDelta: roundChampion ? roundChampion.compositeDelta : 0,
                rejectedReasons: roundCandRecords.filter(r => !r.paretoDecision.accepted).map(r => ({
                    candidateId: r.candidateId,
                    reason: r.paretoDecision.reason,
                    behavioralDelta: r.behavioralContrast.meanBehavioralDelta
                })),
                remainingFailedTasks: (roundChampion ? roundChampion.taskResults.rows : incumbentEval.rows)
                    .filter(r => !r.passed || !r.evidenceVerified)
                    .map(r => ({ taskId: r.taskId, failureDiagnostics: r.failureDiagnostics || 'failed_verification' }))
            };

            if (roundChampion) {
                incumbentSnap = roundChampion.snapshot;
                incumbentEval = roundChampion.taskResults;
                bestCandidateOverall = roundChampion;
            }

            // Adaptive recursion depth & early stopping
            const shouldStop = (!roundChampion && round >= minRoundsBeforeEarlyStop)
                || (roundChampion && roundChampion.compositeDelta < minGainToContinue && round >= minRoundsBeforeEarlyStop)
                || (incumbentEval.passRate === 1 && incumbentEval.verifiedRate === 1 && incumbentEval.compositeScore >= 0.99);
            if (shouldStop) {
                earlyStoppedReason = !roundChampion
                    ? 'no_pareto_improving_candidate'
                    : (incumbentEval.compositeScore >= 0.99 ? 'ceiling_reached_stop' : `early_stop_marginal_gain (${roundChampion.compositeDelta} < ${minGainToContinue})`);
                break;
            }
        }

        // 4. SEPARATE VALIDATION SPLIT CHECK (prevents overfitting to optimization tasks!)
        let validationCheck = { checked: false, passed: true, regressions: 0, baselineScore: null, candidateScore: null };
        if (bestCandidateOverall && Array.isArray(validationTasks) && validationTasks.length > 0 && !budgetExceeded()) {
            const baseVal = await evaluateHarness(initialActive, validationTasks, 'val_baseline');
            const candVal = await evaluateHarness(bestCandidateOverall.snapshot, validationTasks, 'val_candidate');
            let valReg = 0;
            for (let i = 0; i < candVal.rows.length; i++) {
                if (baseVal.rows[i]?.passed && !candVal.rows[i]?.passed) valReg++;
            }
            const valPassed = valReg === 0 && candVal.compositeScore >= baseVal.compositeScore;
            validationCheck = {
                checked: true,
                baselineScore: baseVal.compositeScore,
                candidateScore: candVal.compositeScore,
                baselineVerifiedRate: baseVal.verifiedRate,
                candidateVerifiedRate: candVal.verifiedRate,
                delta: round4(candVal.compositeScore - baseVal.compositeScore),
                regressions: valReg,
                passed: valPassed
            };
            if (!valPassed) {
                rejectedExperiments.push({
                    round: roundsExecuted,
                    stage: 'VALIDATION_SPLIT_GATE',
                    candidateId: bestCandidateOverall.candidateId,
                    proposalSource: bestCandidateOverall.proposalSource,
                    regressions: valReg,
                    reason: `Failed unseen validation split (delta=${validationCheck.delta}, regressions=${valReg})`
                });
            }
        }

        // 5. CROSS-DOMAIN GENERALIZATION & OVERFITTING CHECK
        let crossDomainCheck = { checked: false, passed: true, regressions: 0 };
        if (bestCandidateOverall && validationCheck.passed && Array.isArray(crossDomainCheckTasks) && crossDomainCheckTasks.length > 0 && !budgetExceeded()) {
            const baseCross = await evaluateHarness(initialActive, crossDomainCheckTasks, 'cross_baseline');
            const candCross = await evaluateHarness(bestCandidateOverall.snapshot, crossDomainCheckTasks, 'cross_candidate');
            let crossReg = 0;
            for (let i = 0; i < candCross.rows.length; i++) {
                if (baseCross.rows[i]?.passed && !candCross.rows[i]?.passed) crossReg++;
            }
            const crossPassed = crossReg === 0 && candCross.compositeScore >= baseCross.compositeScore - 0.02;
            crossDomainCheck = {
                checked: true,
                baselineScore: baseCross.compositeScore,
                candidateScore: candCross.compositeScore,
                baselineVerifiedRate: baseCross.verifiedRate,
                candidateVerifiedRate: candCross.verifiedRate,
                delta: round4(candCross.compositeScore - baseCross.compositeScore),
                regressions: crossReg,
                passed: crossPassed
            };
            if (!crossPassed) {
                rejectedExperiments.push({
                    round: roundsExecuted,
                    stage: 'CROSS_DOMAIN_GATE',
                    candidateId: bestCandidateOverall.candidateId,
                    proposalSource: bestCandidateOverall.proposalSource,
                    regressions: crossReg,
                    reason: `Failed cross-domain generalization check (regressions=${crossReg})`
                });
            }
        }

        const netCompositeGain = round4(incumbentEval.compositeScore - initialBaselineEval.compositeScore);
        const netVerifiedGain = round4(incumbentEval.verifiedRate - initialBaselineEval.verifiedRate);
        const highRiskNeedsApproval = bestCandidateOverall
            ? this.registry.requiresHumanApprovalForEdits(bestCandidateOverall.candidate?.edits || {}).requiresApproval
            : false;
        const needsApproval = (requireHumanApproval || highRiskNeedsApproval) && !humanApproved;

        let adopted = false;
        let adoptedVersion = null;
        let adoptedLessonId = null;
        let adoptionReason = 'no_net_gain';

        if (bestCandidateOverall && netCompositeGain > 0 && validationCheck.passed && crossDomainCheck.passed) {
            if (needsApproval) {
                adoptionReason = 'WAITING_FOR_HUMAN_APPROVAL';
            } else {
                const created = this.registry.commitVersion(bestCandidateOverall.snapshot.components, {
                    author: bestCandidateOverall.proposalSource === PROPOSAL_SOURCES.LLM ? 'recursive_llm_optimizer' : 'recursive_heuristic_optimizer',
                    rationale: `RecursiveHarnessOptimizer [${bestCandidateOverall.proposalSource}] (${roundsExecuted} rounds): +${netCompositeGain} composite, +${netVerifiedGain} verified`,
                    activate: true,
                    metrics: {
                        weightedScore: round4(incumbentEval.compositeScore * 100),
                        verifiedSuccessRate: incumbentEval.verifiedRate,
                        avgTokens: incumbentEval.avgTokens
                    }
                });
                adopted = true;
                adoptedVersion = created.version;
                adoptionReason = 'ADOPTED_VERIFIED_RECURSIVE_IMPROVEMENT';

                // Harness-Level Recursion: PERSIST LESSON -> VALIDATE TRANSFER -> UPDATE MEMORY
                const savedLesson = this.persistLesson({
                    runId,
                    domain,
                    proposalSource: bestCandidateOverall.proposalSource,
                    scope: crossDomainCheck.checked && crossDomainCheck.passed ? 'general' : 'domain',
                    validatedTransferDomains: crossDomainCheck.checked && crossDomainCheck.passed ? ['general', domain] : [domain],
                    modifiedComponents: bestCandidateOverall.modifiedComponents,
                    hypothesis: bestCandidateOverall.hypothesis,
                    lesson: bestCandidateOverall.rootCauseAnalysis || bestCandidateOverall.hypothesis,
                    netCompositeGain,
                    netVerifiedGain,
                    adoptedVersion,
                    overfitted: false
                });
                adoptedLessonId = savedLesson.lessonId;

                if (crossDomainCheck.checked) {
                    this.validateLessonTransfer({
                        lessonId: savedLesson.lessonId,
                        targetDomain: crossDomainCheckTasks[0]?.domain || 'cross_domain',
                        transferGain: crossDomainCheck.delta || 0,
                        regressions: crossDomainCheck.regressions || 0,
                        evidenceNote: `Cross-domain gate (${crossDomainCheckTasks.length} tasks)`
                    });
                }
            }
        } else if (bestCandidateOverall && (!validationCheck.passed || !crossDomainCheck.passed)) {
            adoptionReason = !validationCheck.passed ? 'REJECTED_VALIDATION_REGRESSION' : 'REJECTED_CROSS_DOMAIN_REGRESSION';
            this.persistLesson({
                runId,
                domain,
                proposalSource: bestCandidateOverall.proposalSource,
                modifiedComponents: bestCandidateOverall.modifiedComponents,
                hypothesis: bestCandidateOverall.hypothesis,
                rejected: true,
                overfitted: true,
                status: LESSON_STATES.DEMOTED_NO_TRANSFER,
                reason: adoptionReason
            });
        }

        // Strict truthfulness rule: NEVER claim LLM self-improvement unless an LLM-sourced candidate actually won & was adopted!
        const llmSelfImprovementVerified = Boolean(
            adopted
            && bestCandidateOverall
            && bestCandidateOverall.proposalSource === PROPOSAL_SOURCES.LLM
        );

        const finalReport = {
            runId,
            domain,
            explorationMode,
            roundsExecuted,
            earlyStoppedReason,
            proposerTelemetry: {
                llmProposerWired: Boolean(this.proposer.llmProposer),
                totalLlmProposals,
                totalHeuristicProposals,
                proposerTokensUsed,
                winningProposalSource: bestCandidateOverall?.proposalSource || null,
                winningProposerModel: bestCandidateOverall?.proposerModel || null,
                llmSelfImprovementVerified,
                llmProposalLog
            },
            baselineEval: {
                version: initialActive.version,
                passRate: initialBaselineEval.passRate,
                meanTaskScore: initialBaselineEval.meanTaskScore,
                verifiedRate: initialBaselineEval.verifiedRate,
                avgEvidence: initialBaselineEval.avgEvidence,
                avgTokens: initialBaselineEval.avgTokens,
                avgLatencyMs: initialBaselineEval.avgLatencyMs,
                compositeScore: initialBaselineEval.compositeScore
            },
            finalEval: {
                passRate: incumbentEval.passRate,
                meanTaskScore: incumbentEval.meanTaskScore,
                verifiedRate: incumbentEval.verifiedRate,
                avgEvidence: incumbentEval.avgEvidence,
                avgTokens: incumbentEval.avgTokens,
                avgLatencyMs: incumbentEval.avgLatencyMs,
                compositeScore: incumbentEval.compositeScore
            },
            netCompositeGain,
            netVerifiedGain,
            validationCheck,
            crossDomainCheck,
            adopted,
            previousVersion: initialActive.version,
            adoptedVersion,
            adoptedLessonId,
            adoptionReason,
            budgetTelemetry: {
                apiCallsUsed,
                maxApiCalls,
                tokensUsed,
                proposerTokensUsed,
                totalTokens: tokensUsed + proposerTokensUsed,
                maxTokens,
                estimatedCostUsd: round4(((tokensUsed + proposerTokensUsed) / 1e6) * this.estimatedCostPer1MTokens),
                maxCostUsd,
                elapsedMs: Date.now() - startMs,
                maxLatencyMs
            },
            rounds: roundReports,
            rejectedExperiments,
            candidates: allCandidateRecords.map(c => ({
                round: c.round,
                candidateId: c.candidateId,
                proposalSource: c.proposalSource,
                proposerModel: c.proposerModel,
                parentVersion: c.parentVersion,
                modifiedComponents: c.modifiedComponents,
                hypothesis: c.hypothesis,
                verifiedDelta: c.verifiedDelta,
                compositeDelta: c.compositeDelta,
                tokenRatio: c.tokenRatio,
                latencyRatio: c.latencyRatio,
                paretoAccepted: c.paretoDecision.accepted,
                paretoReason: c.paretoDecision.reason,
                verifiedGainPerDollar: c.verifiedGainPerDollar,
                regressions: c.regressions,
                identicalOutputRate: c.behavioralContrast.identicalOutputRate,
                behavioralDelta: c.behavioralContrast.meanBehavioralDelta
            }))
        };
        this._saveRunRecord(finalReport);
        return finalReport;
    }

    /**
     * Post-adoption holdout check with automatic rollback if any regression occurs on unseen holdout tasks.
     */
    async verifyAdoptedOnHoldoutOrRollback({
        previousVersion,
        adoptedVersion,
        holdoutTasks = [],
        probeExecutor,
        adoptedLessonId = null
    } = {}) {
        if (!adoptedVersion || !previousVersion || !Array.isArray(holdoutTasks) || holdoutTasks.length === 0) {
            return { checked: false, rolledBack: false };
        }
        const prevSnap = this.registry.getVersion(previousVersion);
        const adoptedSnap = this.registry.getVersion(adoptedVersion);
        if (!prevSnap || !adoptedSnap) return { checked: false, rolledBack: false };

        const baseRows = [];
        const candRows = [];
        for (const t of holdoutTasks) {
            const b = await probeExecutor(prevSnap, t, { label: 'holdout_base', harnessOverlay: buildHarnessPromptOverlay(prevSnap) });
            const c = await probeExecutor(adoptedSnap, t, { label: 'holdout_adopted', harnessOverlay: buildHarnessPromptOverlay(adoptedSnap) });
            baseRows.push({ taskId: t.id, passed: Boolean(b?.passed), score: Number(b?.taskScore ?? (b?.passed ? 1 : 0)) });
            candRows.push({ taskId: t.id, passed: Boolean(c?.passed), score: Number(c?.taskScore ?? (c?.passed ? 1 : 0)) });
        }
        let regressions = 0;
        for (let i = 0; i < holdoutTasks.length; i++) {
            if (baseRows[i].passed && !candRows[i].passed) regressions++;
        }
        const baseMean = round4(baseRows.reduce((s, r) => s + r.score, 0) / holdoutTasks.length);
        const candMean = round4(candRows.reduce((s, r) => s + r.score, 0) / holdoutTasks.length);
        const delta = round4(candMean - baseMean);

        if (adoptedLessonId) {
            this.validateLessonTransfer({
                lessonId: adoptedLessonId,
                targetDomain: holdoutTasks[0]?.domain || 'unseen_holdout',
                transferGain: delta,
                regressions,
                evidenceNote: `Hidden holdout check (${holdoutTasks.length} tasks)`
            });
        }

        if (regressions > 0 || delta < -0.02) {
            this.rollbackToVersion(previousVersion, `Auto-rollback from ${adoptedVersion}: holdout regressions=${regressions}, delta=${delta}`);
            return { checked: true, rolledBack: true, activeVersion: previousVersion, baseMean, candMean, delta, regressions };
        }
        return { checked: true, rolledBack: false, activeVersion: adoptedVersion, baseMean, candMean, delta, regressions };
    }
}

module.exports = {
    RecursiveHarnessOptimizer,
    computeBehavioralContrast,
    evaluateParetoAdoption,
    buildHarnessPromptOverlay,
    EXPLORATION_MODES,
    LESSON_STATES,
    PROPOSAL_SOURCES
};
