/**
 * core/harness/BenchmarkIntegrity.js
 * Strict Benchmark Adapter Separation (REAL_LLM vs MOCK_MODE), Request-Evidence Verification,
 * Infrastructure vs Capability Failure Accounting, Secret Scrubbing & Zero Seed Leakage Gate.
 */

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { redactSecrets } = require('../evolution/SecurityGovernance');
const { MEMORY_PROVENANCE } = require('../evolution/UnifiedMemorySystem');

const BENCHMARK_MODES = Object.freeze({
    REAL_LLM: 'REAL_LLM',
    MOCK_MODE: 'MOCK_MODE'
});

const OUTCOME_CLASS = Object.freeze({
    PASS: 'PASS',
    CAPABILITY_FAILURE: 'CAPABILITY_FAILURE',
    INFRA_FAILURE: 'INFRA_FAILURE'
});

const SECRET_PATTERN_CHECK = /(?:AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z]{20,}|[?&]key=[^&\s]+)/i;

class BenchmarkIntegrityError extends Error {
    constructor(message, code = 'BENCHMARK_INTEGRITY_VIOLATION', details = null) {
        super(message);
        this.name = 'BenchmarkIntegrityError';
        this.code = code;
        this.details = details;
    }
}

/**
 * Scrub any credential/key tokens from provider telemetry before persisting reports or logs.
 */
function sanitizeProviderEvidence(entries = []) {
    if (!Array.isArray(entries)) return [];
    return entries.map((ev) => {
        if (!ev || typeof ev !== 'object') return null;
        const clean = {
            timestamp: ev.timestamp || new Date().toISOString(),
            provider: String(ev.provider || 'unknown'),
            endpointHost: redactSecrets(String(ev.endpointHost || 'unknown')).replace(/[?&]key=[^&\s]+/gi, ''),
            endpointPath: redactSecrets(String(ev.endpointPath || '')).replace(/[?&]key=[^&\s]+/gi, ''),
            modelRequested: String(ev.modelRequested || ''),
            modelServed: String(ev.modelServed || ev.modelRequested || ''),
            httpStatus: Number(ev.httpStatus || 0),
            ok: Boolean(ev.ok),
            latencyMs: Number(ev.latencyMs || 0),
            temperature: ev.temperature ?? null,
            thinkingLevel: ev.thinkingLevel ?? null,
            maxOutputTokens: ev.maxOutputTokens ?? null,
            usageMetadata: ev.usageMetadata || null,
            responseBytes: Number(ev.responseBytes || 0),
            keySlot: ev.keySlot ?? null,
            isMock: Boolean(ev.isMock)
        };
        const serialized = JSON.stringify(clean);
        if (SECRET_PATTERN_CHECK.test(serialized)) {
            throw new BenchmarkIntegrityError(
                'Secret token pattern detected inside sanitized provider telemetry!',
                'SECRET_LEAK_DETECTED'
            );
        }
        return clean;
    }).filter(Boolean);
}

/**
 * Evaluate task outcome with a deterministic grader and classify into PASS | CAPABILITY_FAILURE | INFRA_FAILURE.
 */
function evaluateBenchmarkTrial(task = {}, result = {}, options = {}) {
    const mode = options.mode === BENCHMARK_MODES.REAL_LLM ? BENCHMARK_MODES.REAL_LLM : BENCHMARK_MODES.MOCK_MODE;
    const rawOutput = String(result?.result ?? result?.output ?? '');
    const httpStatus = Number(result?.httpStatus || 200);
    const evidence = sanitizeProviderEvidence(result?.llmCallEvidence || []);
    const realEvidenceCount = evidence.filter(e => !e.isMock && e.httpStatus >= 200 && e.httpStatus < 600).length;

    const isInfraError = Boolean(
        result?.infraFailure
        || result?.quotaDeferred
        || result?.timedOut
        || result?.status === 'QUOTA_WAITING'
        || result?.status === 'INFRA_QUOTA_ERROR'
        || httpStatus === 429
        || httpStatus === 503
        || httpStatus >= 500
    );

    if (mode === BENCHMARK_MODES.REAL_LLM) {
        if (evidence.some(e => e.isMock)) {
            throw new BenchmarkIntegrityError(
                `Task [${task.id}] recorded mock fetch evidence while running under REAL_LLM mode!`,
                'MOCK_IN_REAL_LLM'
            );
        }
        if (realEvidenceCount === 0 && !isInfraError) {
            return {
                passed: false,
                outcomeClass: OUTCOME_CLASS.INFRA_FAILURE,
                reason: 'missing_real_provider_request_evidence',
                infraFailure: true,
                llmCallEvidence: evidence,
                evidenceVerified: false
            };
        }
    }

    if (isInfraError) {
        return {
            passed: false,
            outcomeClass: OUTCOME_CLASS.INFRA_FAILURE,
            reason: result?.infraFailureReason || result?.error || `http_${httpStatus}`,
            infraFailure: true,
            llmCallEvidence: evidence,
            evidenceVerified: false
        };
    }

    let graderPassed = true;
    let graderReason = 'ok';
    if (typeof task.checkFn === 'function') {
        try {
            const g = task.checkFn(rawOutput, result, task);
            if (typeof g === 'boolean') {
                graderPassed = g;
                graderReason = g ? 'grader_passed' : 'grader_failed';
            } else if (g && typeof g === 'object') {
                graderPassed = Boolean(g.passed);
                graderReason = g.reason || (graderPassed ? 'grader_passed' : 'grader_failed');
            }
        } catch (err) {
            graderPassed = false;
            graderReason = `grader_exception:${err.message}`;
        }
    } else if (Array.isArray(task.expectedComponents) && task.expectedComponents.length > 0) {
        const lower = rawOutput.toLowerCase();
        const missing = task.expectedComponents.filter(c => !lower.includes(String(c).toLowerCase()));
        graderPassed = missing.length === 0 && result?.success !== false;
        graderReason = graderPassed ? 'components_matched' : `missing_components:${missing.join(',')}`;
    } else {
        graderPassed = Boolean(result?.success && rawOutput.trim().length > 0);
        graderReason = graderPassed ? 'execution_succeeded' : 'empty_or_failed';
    }

    const evidenceVerified = Boolean(
        result?.verificationReport?.evidenceVerified
        ?? result?.verification?.verified
        ?? result?.verification?.passed
        ?? (!task.requireEvidence || (Array.isArray(result?.toolCalls) && result.toolCalls.length > 0))
    );

    const passed = Boolean(graderPassed && (!task.requireStrictEvidenceVerification || evidenceVerified));
    return {
        passed,
        outcomeClass: passed ? OUTCOME_CLASS.PASS : OUTCOME_CLASS.CAPABILITY_FAILURE,
        reason: passed ? graderReason : (graderPassed ? 'unverified_evidence' : graderReason),
        infraFailure: false,
        llmCallEvidence: evidence,
        evidenceVerified
    };
}

class BaseBenchmarkAdapter {
    constructor({ mode, orchestrator, pinnedModel = null, provider = 'google_gemini', benchmarkName = 'benchmark' } = {}) {
        this.mode = mode;
        this.orchestrator = orchestrator;
        this.pinnedModel = pinnedModel;
        this.provider = provider;
        this.benchmarkName = benchmarkName;
        this.trials = [];
    }

    computeSummary(extraMeta = {}) {
        const total = this.trials.length;
        const passes = this.trials.filter(t => t.outcomeClass === OUTCOME_CLASS.PASS).length;
        const capabilityFailures = this.trials.filter(t => t.outcomeClass === OUTCOME_CLASS.CAPABILITY_FAILURE).length;
        const infraFailures = this.trials.filter(t => t.outcomeClass === OUTCOME_CLASS.INFRA_FAILURE).length;
        const attemptedNonInfra = passes + capabilityFailures;
        const tokensTotal = this.trials.reduce((s, t) => s + Number(t.tokens || 0), 0);
        const latencyAvgMs = total > 0 ? Math.round(this.trials.reduce((s, t) => s + Number(t.latencyMs || 0), 0) / total) : 0;

        return {
            benchmarkName: this.benchmarkName,
            benchmarkMode: this.mode,
            eligibleForRealEvaluation: this.mode === BENCHMARK_MODES.REAL_LLM,
            provider: this.provider,
            pinnedModel: this.pinnedModel,
            totalTasks: total,
            passedCount: passes,
            capabilityFailureCount: capabilityFailures,
            infraFailureCount: infraFailures,
            rawPassRate: total > 0 ? Math.round((passes / total) * 10000) / 10000 : 0,
            capabilityPassRate: attemptedNonInfra > 0 ? Math.round((passes / attemptedNonInfra) * 10000) / 10000 : 0,
            infraFailureRate: total > 0 ? Math.round((infraFailures / total) * 10000) / 10000 : 0,
            totalTokens: tokensTotal,
            avgLatencyMs: latencyAvgMs,
            trials: this.trials,
            ...extraMeta
        };
    }
}

class RealLlmBenchmarkAdapter extends BaseBenchmarkAdapter {
    constructor(options = {}) {
        super({ ...options, mode: BENCHMARK_MODES.REAL_LLM });
        if (!this.orchestrator || typeof this.orchestrator.execute !== 'function') {
            throw new BenchmarkIntegrityError('RealLlmBenchmarkAdapter requires a live AgentOrchestrator instance.', 'INVALID_ORCHESTRATOR');
        }
        if (this.orchestrator.fetch) {
            throw new BenchmarkIntegrityError('REAL_LLM mode rejects orchestrator instances with injected mock fetch.', 'MOCK_FETCH_FORBIDDEN');
        }
        if (options.mockFetch) {
            throw new BenchmarkIntegrityError('REAL_LLM mode forbids passing mockFetch.', 'MOCK_FETCH_FORBIDDEN');
        }
        if (String(process.env.MOCK_MODE || '').toLowerCase() === 'true') {
            throw new BenchmarkIntegrityError('Cannot construct RealLlmBenchmarkAdapter while MOCK_MODE=true.', 'MOCK_ENV_FORBIDDEN');
        }
        const hasKeys = Boolean(
            (Array.isArray(this.orchestrator.apiKeys) && this.orchestrator.apiKeys.length > 0)
            || process.env.GEMINI_API_KEY
            || process.env.GEMINI_API_KEYS
            || (this.orchestrator.customAi?.enabled && (this.orchestrator.customAi?.apiKey || process.env.CUSTOM_AI_KEY))
        );
        if (!hasKeys) {
            throw new BenchmarkIntegrityError('REAL_LLM mode requires valid configured provider API keys.', 'MISSING_API_KEYS');
        }
    }

    async runTask(task = {}, contextOverrides = {}) {
        if (this.orchestrator.fetch) {
            throw new BenchmarkIntegrityError('Mock fetch detected on orchestrator mid-run in REAL_LLM mode!', 'MOCK_IN_REAL_LLM');
        }

        const t0 = Date.now();
        const modelToUse = contextOverrides.model || this.pinnedModel || this.orchestrator.defaultModel;
        const execContext = {
            taskId: contextOverrides.taskId || `real_${task.id}_${Date.now()}`,
            domain: task.domain || task.category || 'general',
            benchmark: true,
            benchmarkCleanMode: contextOverrides.benchmarkCleanMode !== false,
            excludeSeededMemory: contextOverrides.excludeSeededMemory !== false,
            allowMockFallback: false,
            strictPinnedModel: contextOverrides.strictPinnedModel !== false,
            model: modelToUse,
            executionMode: contextOverrides.executionMode || 'adaptive',
            maxToolIterations: contextOverrides.maxToolIterations || task.maxToolIterations || 8,
            taskBudgetMs: contextOverrides.taskBudgetMs || task.latencyBudgetMs || 90000,
            useCache: false,
            ...contextOverrides
        };

        // Guard against silent mock fallback or runtime fetch injection during execution
        let rawResult;
        try {
            rawResult = await this.orchestrator.execute(task.prompt || task.question, execContext);
        } catch (execErr) {
            rawResult = {
                success: false,
                infraFailure: true,
                infraFailureReason: execErr.message,
                httpStatus: 500,
                error: execErr.message,
                result: '',
                llmCallEvidence: []
            };
        }

        const latencyMs = Date.now() - t0;
        const evalOutcome = evaluateBenchmarkTrial(task, rawResult, { mode: BENCHMARK_MODES.REAL_LLM });
        const modelServed = rawResult?.modelUsed
            || evalOutcome.llmCallEvidence.find(e => e.modelServed)?.modelServed
            || modelToUse;

        const trial = {
            taskId: task.id,
            category: task.category || 'general',
            benchmarkMode: BENCHMARK_MODES.REAL_LLM,
            outcomeClass: evalOutcome.outcomeClass,
            passed: evalOutcome.passed,
            infraFailure: evalOutcome.infraFailure,
            reason: evalOutcome.reason,
            provider: rawResult?.provider || this.provider,
            modelRequested: modelToUse,
            modelServed,
            modelConfig: rawResult?.modelConfig || {
                temperature: execContext.temperature ?? null,
                thinkingLevel: execContext.thinkingLevel ?? null,
                strictPinnedModel: execContext.strictPinnedModel
            },
            llmCallCount: evalOutcome.llmCallEvidence.length,
            llmCallEvidence: evalOutcome.llmCallEvidence,
            tokens: Number(rawResult?.stats?.taskUsage?.totalTokens || rawResult?.stats?.totalTokens || 0),
            latencyMs,
            toolsUsed: (rawResult?.toolCalls || []).map(tc => tc.name),
            evidenceScore: rawResult?.evidenceScore ?? rawResult?.verificationReport?.evidenceScore ?? null,
            evidenceVerified: evalOutcome.evidenceVerified,
            provenanceUsed: rawResult?.evolutionSummary?.provenanceCounts || null,
            legacyExperiencesLoaded: Number(rawResult?.evolutionSummary?.legacyExperiencesCount || 0),
            outputExcerpt: redactSecrets(String(rawResult?.result || '')).slice(0, 320),
            rawResult
        };

        this.trials.push(trial);
        return trial;
    }
}

class MockBenchmarkAdapter extends BaseBenchmarkAdapter {
    constructor(options = {}) {
        super({ ...options, mode: BENCHMARK_MODES.MOCK_MODE });
        if (!this.orchestrator || typeof this.orchestrator.execute !== 'function') {
            throw new BenchmarkIntegrityError('MockBenchmarkAdapter requires an AgentOrchestrator instance.', 'INVALID_ORCHESTRATOR');
        }
    }

    async runTask(task = {}, contextOverrides = {}) {
        const t0 = Date.now();
        const rawResult = await this.orchestrator.execute(task.prompt || task.question, {
            taskId: contextOverrides.taskId || `mock_${task.id}_${Date.now()}`,
            domain: task.domain || task.category || 'general',
            benchmark: true,
            benchmarkCleanMode: contextOverrides.benchmarkCleanMode !== false,
            enableEvolutionOnMock: contextOverrides.enableEvolutionOnMock ?? false,
            model: contextOverrides.model || this.pinnedModel || 'mock-model',
            executionMode: contextOverrides.executionMode || 'adaptive',
            useCache: false,
            ...contextOverrides
        });
        const evalOutcome = evaluateBenchmarkTrial(task, rawResult, { mode: BENCHMARK_MODES.MOCK_MODE });
        const trial = {
            taskId: task.id,
            category: task.category || 'general',
            benchmarkMode: BENCHMARK_MODES.MOCK_MODE,
            syntheticTest: true,
            eligibleForRealEvaluation: false,
            outcomeClass: evalOutcome.outcomeClass,
            passed: evalOutcome.passed,
            infraFailure: evalOutcome.infraFailure,
            reason: evalOutcome.reason,
            tokens: Number(rawResult?.stats?.taskUsage?.totalTokens || 0),
            latencyMs: Date.now() - t0,
            outputExcerpt: redactSecrets(String(rawResult?.result || '')).slice(0, 240)
        };
        this.trials.push(trial);
        return trial;
    }
}

function createBenchmarkAdapter(options = {}) {
    const mode = String(options.mode || '').toUpperCase();
    if (mode === BENCHMARK_MODES.REAL_LLM) {
        return new RealLlmBenchmarkAdapter(options);
    }
    if (mode === BENCHMARK_MODES.MOCK_MODE) {
        return new MockBenchmarkAdapter(options);
    }
    throw new BenchmarkIntegrityError(
        `Unknown benchmark mode "${options.mode}". Must explicitly specify REAL_LLM or MOCK_MODE.`,
        'INVALID_BENCHMARK_MODE'
    );
}

/**
 * Verify a real-LLM benchmark report contains zero mock contamination, zero secret leaks, and real provider evidence.
 */
function assertRealBenchmarkReport(report, { requireZeroSeedLeakage = false } = {}) {
    if (!report || report.benchmarkMode !== BENCHMARK_MODES.REAL_LLM || report.eligibleForRealEvaluation !== true) {
        throw new BenchmarkIntegrityError('Report is not an authentic REAL_LLM benchmark report.', 'NON_REAL_REPORT');
    }
    const trials = Array.isArray(report.trials) ? report.trials : [];
    if (trials.length === 0) {
        throw new BenchmarkIntegrityError('REAL_LLM report contains zero trials.', 'EMPTY_REPORT');
    }
    for (const t of trials) {
        if (t.benchmarkMode !== BENCHMARK_MODES.REAL_LLM || t.syntheticTest) {
            throw new BenchmarkIntegrityError(`Mock trial [${t.taskId}] contaminated REAL_LLM report!`, 'MOCK_CONTAMINATION');
        }
        const ev = Array.isArray(t.llmCallEvidence) ? t.llmCallEvidence : [];
        if (ev.some(e => e.isMock)) {
            throw new BenchmarkIntegrityError(`Trial [${t.taskId}] contains mock HTTP call evidence!`, 'MOCK_HTTP_EVIDENCE');
        }
        if (t.outcomeClass !== OUTCOME_CLASS.INFRA_FAILURE && ev.filter(e => !e.isMock).length === 0) {
            throw new BenchmarkIntegrityError(`Trial [${t.taskId}] claims non-infra outcome without real provider HTTP evidence!`, 'MISSING_HTTP_EVIDENCE');
        }
        if (requireZeroSeedLeakage) {
            if (Number(t.legacyExperiencesLoaded || 0) > 0) {
                throw new BenchmarkIntegrityError(`Seed leakage in trial [${t.taskId}]: legacyExperiencesLoaded > 0!`, 'SEED_LEAKAGE');
            }
            if (t.provenanceUsed && (t.provenanceUsed[MEMORY_PROVENANCE.SEEDED] > 0 || t.provenanceUsed[MEMORY_PROVENANCE.DEV_PROVIDED] > 0)) {
                throw new BenchmarkIntegrityError(`Seed/Dev memory leakage in trial [${t.taskId}]!`, 'PROVENANCE_LEAKAGE');
            }
        }
    }
    if (SECRET_PATTERN_CHECK.test(JSON.stringify(report))) {
        throw new BenchmarkIntegrityError('API secret leaked inside benchmark report!', 'SECRET_LEAK_DETECTED');
    }
    return true;
}

/**
 * Compute SHA-256 fingerprint of a dataset file or task array to verify zero train/holdout overlap.
 */
function verifyDisjointTaskSplits(trainTasks = [], validationTasks = [], holdoutTasks = []) {
    const normPrompt = (t) => String(t?.prompt || t?.question || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const trainIds = new Set(trainTasks.map(t => t.id));
    const valIds = new Set(validationTasks.map(t => t.id));
    const holdIds = new Set(holdoutTasks.map(t => t.id));
    const trainPrompts = new Set(trainTasks.map(normPrompt));
    const valPrompts = new Set(validationTasks.map(normPrompt));

    const idOverlaps = [];
    const promptOverlaps = [];
    for (const h of holdoutTasks) {
        if (trainIds.has(h.id) || valIds.has(h.id)) idOverlaps.push(h.id);
        const np = normPrompt(h);
        if (np && (trainPrompts.has(np) || valPrompts.has(np))) promptOverlaps.push(h.id);
    }
    for (const v of validationTasks) {
        if (trainIds.has(v.id)) idOverlaps.push(v.id);
        if (trainPrompts.has(normPrompt(v))) promptOverlaps.push(v.id);
    }

    const digest = (list) => crypto.createHash('sha256')
        .update(JSON.stringify(list.map(t => ({ id: t.id, prompt: normPrompt(t) }))))
        .digest('hex')
        .slice(0, 12);

    return {
        disjoint: idOverlaps.length === 0 && promptOverlaps.length === 0,
        idOverlaps: Array.from(new Set(idOverlaps)),
        promptOverlaps: Array.from(new Set(promptOverlaps)),
        counts: {
            train: trainTasks.length,
            validation: validationTasks.length,
            holdout: holdoutTasks.length
        },
        hashes: {
            train: digest(trainTasks),
            validation: digest(validationTasks),
            holdout: digest(holdoutTasks)
        }
    };
}

module.exports = {
    BENCHMARK_MODES,
    OUTCOME_CLASS,
    BenchmarkIntegrityError,
    sanitizeProviderEvidence,
    evaluateBenchmarkTrial,
    RealLlmBenchmarkAdapter,
    MockBenchmarkAdapter,
    createBenchmarkAdapter,
    assertRealBenchmarkReport,
    verifyDisjointTaskSplits
};
