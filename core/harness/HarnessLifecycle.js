/**
 * core/harness/HarnessLifecycle.js
 * Phase 1 & Phase 11 Automatic Harness² Lifecycle, Persistent State Recovery & Process-Safe Concurrency:
 * 1. ExecutionTraceCollector — collects & scrubs completed AgentOrchestrator task traces safely
 * 2. HarnessTriggerPolicy — failure-rate / complexity / experience-threshold / cooldown / budget gating
 * 3. HarnessExecutionAdapter — runs probes against real AgentOrchestrator extracting complete tool/evidence/quota telemetry
 * 4. HarnessOptimizationStateManager — unique optimizationRunId, durable FSM job persistence, PID-safe file locks
 * 5. BackgroundOptimizationScheduler — bounded concurrency, duplicate guard, restart job recovery & graceful shutdown
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { stripAnswerLeakage } = require('./HarnessProposer');

const JOB_STATES = Object.freeze([
    'QUEUED',
    'TRACE_ANALYSIS',
    'PROPOSING',
    'PROBING',
    'COMPOSING',
    'EVALUATING',
    'ADOPTING',
    'REFLECTING',
    'COMPLETED',
    'FAILED',
    'INVALIDATED',
    'CANCELLED'
]);

const TERMINAL_JOB_STATES = new Set(['COMPLETED', 'FAILED', 'INVALIDATED', 'CANCELLED']);

const VERIFICATION_STATES = Object.freeze({
    VERIFIED: 'VERIFIED',
    FAILED: 'FAILED',
    UNKNOWN: 'UNKNOWN',
    NOT_REQUIRED: 'NOT_REQUIRED'
});

/**
 * Derive authoritative verification state without conflating task completion with evidence verification.
 */
function resolveTraceVerification(trace = {}) {
    const errs = Array.isArray(trace.errors) ? trace.errors : (trace.error ? [trace.error] : []);
    const mode = String(trace.mode || 'adaptive').toLowerCase();
    const complexityScore = Number(trace.complexityScore ?? (mode === 'fast' ? 1 : 2));
    const explicit = String(trace.verificationStatus || trace.verification?.status || '').toUpperCase();

    if (Object.values(VERIFICATION_STATES).includes(explicit)) {
        if (explicit === VERIFICATION_STATES.VERIFIED && errs.length > 0) {
            return VERIFICATION_STATES.FAILED;
        }
        return explicit;
    }

    if (trace.verification && typeof trace.verification === 'object') {
        if (trace.verification.passed === false || trace.verification.verified === false) {
            return VERIFICATION_STATES.FAILED;
        }
        if (trace.verification.passed === true || trace.verification.verified === true) {
            return errs.length === 0 ? VERIFICATION_STATES.VERIFIED : VERIFICATION_STATES.FAILED;
        }
        return VERIFICATION_STATES.UNKNOWN;
    }

    if (errs.length > 0 || trace.success === false || trace.taskCompleted === false) {
        return VERIFICATION_STATES.FAILED;
    }

    // Explicit caller verification flag (used in controlled test assertions with verification=null)
    if (trace.verified === false) return VERIFICATION_STATES.FAILED;
    if (trace.verified === true && Number.isFinite(trace.qualityScore) && Number.isFinite(trace.evidenceScore)) {
        return VERIFICATION_STATES.VERIFIED;
    }

    if (
        trace.verificationNotRequired === true
        || trace.verificationRequired === false
        || (mode === 'fast' && complexityScore <= 1 && !trace.requiresEvidence && !trace.requireEvidence)
    ) {
        return VERIFICATION_STATES.NOT_REQUIRED;
    }

    // Default for unverified / non-trivial traces is strictly UNKNOWN — NEVER VERIFIED!
    return VERIFICATION_STATES.UNKNOWN;
}

function atomicWriteJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    const bak = `${filePath}.bak`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    if (fs.existsSync(filePath)) {
        try { fs.copyFileSync(filePath, bak); } catch (_) {}
    }
    fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = null) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (_) {
        const bak = `${filePath}.bak`;
        try {
            if (fs.existsSync(bak)) return JSON.parse(fs.readFileSync(bak, 'utf8'));
        } catch (__) {}
    }
    return fallback;
}

function isPidAlive(pid) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

/**
 * Cross-process file lock with stale PID/TTL expiry recovery (Phase 11).
 */
async function withProcessFileLock(lockFilePath, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
    fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    let acquiredFd = null;

    while (acquiredFd === null) {
        try {
            acquiredFd = fs.openSync(lockFilePath, 'wx');
            fs.writeFileSync(acquiredFd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
            break;
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            // Reclaim lock if owning PID died or lock exceeded stale TTL
            try {
                const raw = fs.readFileSync(lockFilePath, 'utf8');
                const meta = JSON.parse(raw || '{}');
                const age = Date.now() - Number(meta.acquiredAt || 0);
                if (age > staleMs || (meta.pid && meta.pid !== process.pid && !isPidAlive(meta.pid))) {
                    fs.unlinkSync(lockFilePath);
                    continue;
                }
            } catch (_) {
                try {
                    const st = fs.statSync(lockFilePath);
                    if (Date.now() - st.mtimeMs > staleMs) {
                        fs.unlinkSync(lockFilePath);
                        continue;
                    }
                } catch (__) {}
            }
            if (Date.now() >= deadline) {
                throw new Error(`Process file lock timeout (${lockFilePath}) after ${timeoutMs}ms`);
            }
            await new Promise(r => setTimeout(r, 40));
        }
    }

    try {
        return await fn();
    } finally {
        try { fs.closeSync(acquiredFd); } catch (_) {}
        try { fs.unlinkSync(lockFilePath); } catch (_) {}
    }
}

class ExecutionTraceCollector {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.tracesPath = options.tracesPath || path.join(this.baseDir, 'memory', 'harness', 'execution_traces.json');
        this.maxStoredTraces = Number(options.maxStoredTraces || 200);
        fs.mkdirSync(path.dirname(this.tracesPath), { recursive: true });
    }

    _readAll() {
        const data = readJsonSafe(this.tracesPath, { traces: [], lastOptimizedExperienceCount: 0 });
        if (!Array.isArray(data.traces)) data.traces = [];
        return data;
    }

    recordTrace(rawTrace = {}) {
        const clean = stripAnswerLeakage(rawTrace);
        const errs = Array.isArray(clean.errors) ? clean.errors : (clean.error ? [clean.error] : []);
        const mode = String(clean.mode || 'adaptive').toLowerCase();
        const complexityScore = Number(clean.complexityScore ?? (mode === 'fast' ? 1 : 2));
        const toolCallsList = Array.isArray(clean.toolCalls) ? clean.toolCalls.slice(0, 20) : [];
        const evidenceCount = Array.isArray(clean.evidence) ? clean.evidence.length : 0;

        // Strictly separate task completion from evidence verification (P1)
        const taskCompleted = clean.taskCompleted !== undefined
            ? Boolean(clean.taskCompleted)
            : (clean.success !== undefined ? Boolean(clean.success && errs.length === 0) : errs.length === 0);
        const verificationStatus = resolveTraceVerification({ ...clean, mode, complexityScore, errors: errs, taskCompleted });
        const evidenceVerified = verificationStatus === VERIFICATION_STATES.VERIFIED;
        const verificationCleared = evidenceVerified || verificationStatus === VERIFICATION_STATES.NOT_REQUIRED;

        // Never assume task success === quality 88; derive quality honestly when missing or unverified
        let qualityScore;
        const hasExplicitQuality = clean.qualityScore !== null && clean.qualityScore !== undefined && Number.isFinite(Number(clean.qualityScore));
        if (hasExplicitQuality && (verificationStatus !== VERIFICATION_STATES.UNKNOWN || clean.qualityMeasured === true)) {
            qualityScore = Number(clean.qualityScore);
        } else if (!taskCompleted || verificationStatus === VERIFICATION_STATES.FAILED) {
            qualityScore = clean.evidenceScore !== null && clean.evidenceScore !== undefined
                ? Math.max(10, Math.min(48, Math.round(Number(clean.evidenceScore) * 100)))
                : 35;
        } else if (verificationStatus === VERIFICATION_STATES.UNKNOWN) {
            qualityScore = clean.evidenceScore !== null && clean.evidenceScore !== undefined
                ? Math.min(72, Math.round(Number(clean.evidenceScore) * 100))
                : ((toolCallsList.length > 0 || evidenceCount > 0) ? 58 : 38);
        } else if (verificationStatus === VERIFICATION_STATES.NOT_REQUIRED) {
            qualityScore = hasExplicitQuality
                ? Number(clean.qualityScore)
                : (String(clean.output || clean.result || '').trim().length > 0 ? 78 : 50);
        } else {
            qualityScore = clean.evidenceScore !== null && clean.evidenceScore !== undefined
                ? Math.max(70, Math.round(Number(clean.evidenceScore) * 100))
                : 84;
        }

        const record = {
            traceId: clean.traceId || `tr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date().toISOString(),
            taskId: clean.taskId || null,
            domain: String(clean.domain || 'general').toLowerCase(),
            mode,
            complexityScore,
            taskCompleted,
            verificationStatus,
            evidenceVerified,
            verified: evidenceVerified,
            verificationCleared,
            evidenceScore: clean.evidenceScore !== null && clean.evidenceScore !== undefined ? Number(clean.evidenceScore) : null,
            qualityScore,
            qualityScoreProvided: hasExplicitQuality,
            errors: errs,
            errorCount: errs.length,
            infraFailure: Boolean(clean.infraFailure),
            latencyMs: Number(clean.latencyMs || 0),
            tokenUsage: clean.tokenUsage || { totalTokens: Number(clean.tokensUsed || 0) },
            tokenBreakdown: clean.tokenBreakdown || null,
            toolCallsCount: toolCallsList.length,
            toolCalls: toolCallsList,
            evidenceCount,
            outputExcerpt: String(clean.output || clean.result || '').slice(0, 600),
            isBenchmark: Boolean(clean.isBenchmark),
            experienceCountSnapshot: Number(clean.experienceCountSnapshot || 0)
        };

        const store = this._readAll();
        store.traces.push(record);
        if (store.traces.length > this.maxStoredTraces) {
            store.traces = store.traces.slice(-this.maxStoredTraces);
        }
        atomicWriteJson(this.tracesPath, store);
        return record;
    }

    getRecentTraces({ domain = null, limit = 25, excludeBenchmarks = true } = {}) {
        const store = this._readAll();
        return store.traces
            .filter(t => (!excludeBenchmarks || !t.isBenchmark) && (!domain || t.domain === String(domain).toLowerCase()))
            .slice(-limit);
    }

    markExperienceMilestoneSynced(count) {
        const store = this._readAll();
        store.lastOptimizedExperienceCount = Number(count || store.lastOptimizedExperienceCount || 0);
        atomicWriteJson(this.tracesPath, store);
    }

    getLastOptimizedExperienceCount() {
        return Number(this._readAll().lastOptimizedExperienceCount || 0);
    }

    analyzeTraceWindow(traces = []) {
        const list = Array.isArray(traces) ? traces : [];
        const n = list.length;
        if (n === 0) {
            return { count: 0, failureRate: 0, avgQuality: 0, avgLatencyMs: 0, avgTokens: 0, deficitCount: 0, unverifiedCount: 0 };
        }
        const isCleared = (t) => t.verificationStatus
            ? (t.verificationStatus === VERIFICATION_STATES.VERIFIED || t.verificationStatus === VERIFICATION_STATES.NOT_REQUIRED)
            : Boolean(t.evidenceVerified ?? t.verified);
        const unverifiedCount = list.filter(t => t.verificationStatus === VERIFICATION_STATES.UNKNOWN || (!t.verificationStatus && !t.verified)).length;
        const deficits = list.filter(t => !isCleared(t) || t.errorCount > 0 || Number(t.qualityScore || 0) < 82).length;
        const avgQuality = list.reduce((s, t) => s + Number(t.qualityScore || 0), 0) / n;
        const avgLatencyMs = list.reduce((s, t) => s + t.latencyMs, 0) / n;
        const avgTokens = list.reduce((s, t) => s + (t.tokenUsage?.totalTokens || 0), 0) / n;
        return {
            count: n,
            deficitCount: deficits,
            unverifiedCount,
            failureRate: Math.round((deficits / n) * 10000) / 10000,
            avgQuality: Math.round(avgQuality * 100) / 100,
            avgLatencyMs: Math.round(avgLatencyMs),
            avgTokens: Math.round(avgTokens)
        };
    }
}

class HarnessTriggerPolicy {
    constructor(options = {}) {
        this.policy = {
            minComplexityScore: 2,
            qualityThreshold: 82,
            latencyThresholdMs: 90000,
            cooldownMs: 60000,
            maxOptimizationBudgetTokens: 120000,
            windowSize: 6,
            windowFailureRateThreshold: 0.25,
            experienceMilestoneStep: 10,
            allowImmediateOnSevereFailure: true,
            ...(options || {})
        };
    }

    evaluate(trace = {}, runtimeState = {}, opts = {}) {
        if (opts.force === true) {
            return { trigger: true, reason: 'explicit_force_trigger', severity: 'forced' };
        }
        if (trace.isBenchmark && !opts.allowBenchmarkTrigger) {
            return { trigger: false, reason: 'benchmark_auto_trigger_suppressed' };
        }

        const now = Date.now();
        const lastOptAt = Number(runtimeState.lastOptimizationAt || 0);
        if (now - lastOptAt < this.policy.cooldownMs && !opts.ignoreCooldown) {
            return { trigger: false, reason: 'cooldown_active' };
        }

        const tokensSpent = Number(runtimeState.optimizationTokensSpent || 0);
        if (tokensSpent >= this.policy.maxOptimizationBudgetTokens && !opts.ignoreBudget) {
            return { trigger: false, reason: 'optimization_token_budget_exhausted' };
        }

        if (runtimeState.tokenBudgetManager && !opts.ignoreBudget) {
            const capCheck = runtimeState.tokenBudgetManager.canSpendOptimizationTokens(8000);
            if (!capCheck.allowed) {
                return { trigger: false, reason: capCheck.reason };
            }
        }

        if (runtimeState.healthMonitor && runtimeState.modelRouter && !opts.ignoreQuotaHealth) {
            const qCheck = runtimeState.healthMonitor.canRunBackgroundWork(runtimeState.modelRouter, runtimeState.pinnedModel);
            if (!qCheck.allowed) {
                return { trigger: false, reason: `quota_protection:${qCheck.reason}` };
            }
        }

        if ((runtimeState.runningCount || 0) >= (runtimeState.maxConcurrent || 1)) {
            return { trigger: false, reason: 'concurrency_limit_reached' };
        }

        const errCount = Array.isArray(trace.errors) ? trace.errors.length : (trace.error ? 1 : 0);
        const latencyMs = Number(trace.latencyMs || 0);
        const mode = String(trace.mode || 'standard').toLowerCase();
        const complexity = Number(trace.complexityScore ?? (mode === 'fast' ? 1 : 2));
        const verificationStatus = resolveTraceVerification({ ...trace, mode, complexityScore: complexity, errors: Array.isArray(trace.errors) ? trace.errors : (trace.error ? [trace.error] : []) });
        const evidenceVerified = verificationStatus === VERIFICATION_STATES.VERIFIED;
        const verificationCleared = evidenceVerified || verificationStatus === VERIFICATION_STATES.NOT_REQUIRED;
        const explicitQ = trace.qualityScore !== null && trace.qualityScore !== undefined && Number.isFinite(Number(trace.qualityScore));
        const qualityScore = explicitQ
            ? Number(trace.qualityScore)
            : (verificationStatus === VERIFICATION_STATES.VERIFIED ? 85 : (verificationStatus === VERIFICATION_STATES.NOT_REQUIRED ? 78 : 45));

        // Rule: Never waste optimization cycles on simple trivial clean tasks whose verification is NOT_REQUIRED or VERIFIED
        if (mode === 'fast' && errCount === 0 && verificationCleared && qualityScore >= this.policy.qualityThreshold) {
            return { trigger: false, reason: 'trivial_fast_task_clean', verificationStatus };
        }
        if (complexity < this.policy.minComplexityScore && errCount === 0 && verificationCleared && qualityScore >= this.policy.qualityThreshold) {
            return { trigger: false, reason: 'below_complexity_and_quality_thresholds', verificationStatus };
        }

        // Severe or single-task threshold triggers (never treats UNKNOWN as VERIFIED!)
        if (verificationStatus === VERIFICATION_STATES.FAILED) {
            return { trigger: true, reason: 'verification_deficit', severity: 'high', verificationStatus };
        }
        if (verificationStatus === VERIFICATION_STATES.UNKNOWN) {
            return { trigger: true, reason: 'verification_status_unknown', severity: 'medium', verificationStatus };
        }
        if (errCount > 0 && !trace.infraFailure) return { trigger: true, reason: 'execution_errors_detected', severity: 'high', verificationStatus };
        if (qualityScore < this.policy.qualityThreshold) return { trigger: true, reason: `low_quality_score_${qualityScore}`, severity: 'medium', verificationStatus };
        if (latencyMs > this.policy.latencyThresholdMs) return { trigger: true, reason: `high_latency_${latencyMs}ms`, severity: 'medium', verificationStatus };

        // Window failure-rate check
        const recentWindow = Array.isArray(runtimeState.recentTraces) ? runtimeState.recentTraces.slice(-this.policy.windowSize) : [];
        if (recentWindow.length >= 3) {
            const fails = recentWindow.filter(t => {
                const st = resolveTraceVerification(t);
                const cleared = st === VERIFICATION_STATES.VERIFIED || st === VERIFICATION_STATES.NOT_REQUIRED;
                return !cleared || t.errorCount > 0 || Number(t.qualityScore || 0) < this.policy.qualityThreshold;
            }).length;
            const rate = fails / recentWindow.length;
            if (rate >= this.policy.windowFailureRateThreshold) {
                return { trigger: true, reason: `window_failure_rate_${Math.round(rate * 100)}pct`, severity: 'medium', verificationStatus };
            }
        }

        // Experience accumulation threshold trigger (Phase 1 requirement)
        const expNow = Number(runtimeState.experienceCount || trace.experienceCountSnapshot || 0);
        const expLast = Number(runtimeState.lastOptimizedExperienceCount || 0);
        if (expNow > 0 && expNow - expLast >= this.policy.experienceMilestoneStep) {
            return { trigger: true, reason: `experience_milestone_delta_${expNow - expLast}`, severity: 'low', verificationStatus };
        }

        return { trigger: false, reason: 'clean_high_performing_trace', verificationStatus };
    }
}

class HarnessExecutionAdapter {
    /**
     * Bind ProbeRunner directly to real AgentOrchestrator execution, returning complete tools/evidence/quota telemetry.
     */
    static createOrchestratorExecutor(orchestrator, defaults = {}) {
        if (!orchestrator || typeof orchestrator.execute !== 'function') {
            throw new Error('HarnessExecutionAdapter requires a valid AgentOrchestrator instance');
        }
        return async function realOrchestratorProbeExecutor(isolatedEnv, benchTask, runIndex) {
            const t0 = Date.now();
            const controls = isolatedEnv.controlInvariants || {};
            const taskId = `h2p_${isolatedEnv.candidateId}_${benchTask.id}_r${runIndex}_${Date.now()}`;
            const maxIter = Math.min(Number(controls.maxToolIterations || defaults.maxToolIterations || 8), 16);

            const res = await orchestrator.execute(benchTask.prompt || benchTask.task, {
                taskId,
                domain: benchTask.domain || benchTask.category || 'general',
                executionMode: defaults.executionMode || 'adaptive',
                harnessOverride: isolatedEnv,
                model: controls.model,
                strictPinnedModel: controls.strictPinnedModel !== false,
                temperature: controls.temperature,
                thinkingLevel: controls.samplingParams?.thinkingLevel,
                maxToolIterations: maxIter,
                toolBudget: controls.toolBudget || maxIter,
                taskBudgetMs: Number(controls.timeoutMs || defaults.timeoutMs || 120000),
                useCache: controls.cachePolicy !== 'bypass_for_probes',
                benchmark: true,
                harnessProbe: true,
                disableAutoHarnessOptimize: true
            });

            const dt = Date.now() - t0;
            const structuredToolCalls = Array.isArray(res.toolCalls) && res.toolCalls.length > 0
                ? res.toolCalls
                : (res.executionLog || []).filter(e => e && (e.tool || e.data?.tools)).flatMap(e => {
                    if (e.tool) return [{ name: e.tool, args: e.args || {} }];
                    return (e.data?.tools || []).map(name => ({ name, args: {} }));
                });

            const structuredEvidence = Array.isArray(res.evidence) && res.evidence.length > 0
                ? res.evidence
                : structuredToolCalls.map(tc => ({
                    source: tc.name,
                    snippet: tc.outputSnippet || ''
                }));

            const errors = Array.isArray(res.errors)
                ? res.errors
                : (res.error ? [res.error] : []);

            return {
                success: Boolean(res.success),
                status: res.status || (res.success ? 'COMPLETED' : 'FAILED'),
                output: String(res.result || ''),
                result: String(res.result || ''),
                executionLog: res.executionLog || [],
                toolCalls: structuredToolCalls,
                evidence: structuredEvidence,
                artifactPaths: Array.isArray(res.artifactPaths) ? res.artifactPaths : [],
                verification: res.verification || null,
                tokenUsage: res.stats?.taskUsage || { totalTokens: Number(res.stats?.totalTokens || 0) },
                tokenBreakdown: res.tokenBreakdown || null,
                latencyMs: dt,
                modelUsed: res.modelUsed || res.stats?.modelUsed || controls.model,
                provider: res.provider || controls.provider || 'google_gemini',
                infraFailure: Boolean(res.infraFailure || res.quotaDeferred || res.status === 'QUOTA_WAITING' || res.status === 'INFRA_QUOTA_ERROR'),
                infraFailureReason: res.infraFailureReason || (res.quotaDeferred ? 'QUOTA_429' : null),
                httpStatus: Number(res.httpStatus || (res.quotaDeferred ? 429 : 200)),
                llmCallEvidence: Array.isArray(res.llmCallEvidence) ? res.llmCallEvidence : [],
                modelConfig: res.modelConfig || null,
                errors
            };
        };
    }
}

class HarnessOptimizationStateManager {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.jobsDir = options.jobsDir || path.join(this.baseDir, 'memory', 'harness', 'jobs');
        this.indexPath = path.join(this.jobsDir, 'index.json');
        this.stateMetaPath = path.join(this.baseDir, 'memory', 'harness', 'optimizer_state.json');
        this.lockPath = path.join(this.baseDir, 'memory', 'harness', '.optimizer.lock');
        fs.mkdirSync(this.jobsDir, { recursive: true });
    }

    generateRunId(prefix = 'opt') {
        const rand = crypto.randomBytes(4).toString('hex');
        return `${prefix}_${Date.now()}_${rand}`;
    }

    _jobPath(runId) {
        const safe = String(runId || 'job').replace(/[^a-zA-Z0-9._-]/g, '_');
        return path.join(this.jobsDir, `${safe}.json`);
    }

    createJob({
        optimizationRunId = null,
        trace = {},
        tasks = null,
        policyOverrides = {},
        controlInvariants = {},
        reason = 'auto',
        fingerprint = null
    } = {}) {
        const runId = optimizationRunId || this.generateRunId('opt');
        const cleanTrace = stripAnswerLeakage(trace);
        const domain = String(cleanTrace.domain || 'general').toLowerCase();
        const fp = fingerprint || crypto.createHash('sha256')
            .update(JSON.stringify({ domain, taskId: cleanTrace.taskId || null, errors: cleanTrace.errors || [], reason }))
            .digest('hex')
            .slice(0, 12);

        const job = {
            optimizationRunId: runId,
            fingerprint: fp,
            pid: process.pid,
            status: 'QUEUED',
            stageHistory: [{ state: 'QUEUED', timestamp: new Date().toISOString() }],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            reason,
            trace: cleanTrace,
            tasks: Array.isArray(tasks) ? tasks : null,
            policyOverrides,
            controlInvariants,
            result: null,
            error: null
        };
        atomicWriteJson(this._jobPath(runId), job);
        this._upsertIndex(job);
        return job;
    }

    transitionJob(runId, nextState, patch = {}) {
        const job = this.getJob(runId);
        if (!job) return null;
        if (JOB_STATES.includes(nextState)) {
            job.status = nextState;
            job.stageHistory.push({ state: nextState, timestamp: new Date().toISOString() });
        }
        Object.assign(job, patch, {
            pid: process.pid,
            updatedAt: new Date().toISOString()
        });
        atomicWriteJson(this._jobPath(runId), job);
        this._upsertIndex(job);
        return job;
    }

    getJob(runId) {
        return readJsonSafe(this._jobPath(runId), null);
    }

    _upsertIndex(job) {
        const idx = readJsonSafe(this.indexPath, { jobs: [] });
        if (!Array.isArray(idx.jobs)) idx.jobs = [];
        const summary = {
            optimizationRunId: job.optimizationRunId,
            fingerprint: job.fingerprint,
            status: job.status,
            pid: job.pid,
            reason: job.reason,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt
        };
        const pos = idx.jobs.findIndex(j => j.optimizationRunId === job.optimizationRunId);
        if (pos >= 0) idx.jobs[pos] = summary;
        else idx.jobs.push(summary);
        if (idx.jobs.length > 200) idx.jobs = idx.jobs.slice(-200);
        atomicWriteJson(this.indexPath, idx);
    }

    listJobs(limit = 25) {
        const idx = readJsonSafe(this.indexPath, { jobs: [] });
        return Array.isArray(idx.jobs) ? idx.jobs.slice(-limit) : [];
    }

    hasActiveOrDuplicateJob(fingerprint) {
        const idx = readJsonSafe(this.indexPath, { jobs: [] });
        for (const item of (idx.jobs || [])) {
            if (TERMINAL_JOB_STATES.has(item.status)) continue;
            if (item.fingerprint === fingerprint) return true;
        }
        return false;
    }

    /**
     * Find jobs interrupted in non-terminal state (from previous dead PID or current restart recovery).
     */
    getRecoverableJobs({ includeDeadPidsOnly = true } = {}) {
        const idx = readJsonSafe(this.indexPath, { jobs: [] });
        const recoverable = [];
        for (const item of (idx.jobs || [])) {
            if (TERMINAL_JOB_STATES.has(item.status)) continue;
            if (includeDeadPidsOnly && item.pid === process.pid) continue;
            const fullJob = this.getJob(item.optimizationRunId);
            if (fullJob && !TERMINAL_JOB_STATES.has(fullJob.status)) {
                recoverable.push(fullJob);
            }
        }
        return recoverable;
    }

    loadOptimizerRuntimeMeta() {
        return readJsonSafe(this.stateMetaPath, {
            lastOptimizationAt: 0,
            optimizationTokensSpent: 0,
            totalRunsCompleted: 0,
            totalAdoptions: 0
        });
    }

    saveOptimizerRuntimeMeta(meta = {}) {
        atomicWriteJson(this.stateMetaPath, {
            ...this.loadOptimizerRuntimeMeta(),
            ...meta,
            updatedAt: new Date().toISOString()
        });
    }

    async withLock(fn) {
        return withProcessFileLock(this.lockPath, fn);
    }
}

class BackgroundOptimizationScheduler {
    constructor({ optimizer = null, stateManager = null, maxConcurrent = 1 } = {}) {
        this.optimizer = optimizer;
        this.stateManager = stateManager;
        this.maxConcurrent = Math.max(1, Number(maxConcurrent || 1));
        this._queue = [];
        this._activePromises = new Map();
        this._shuttingDown = false;
        this._draining = false;
    }

    schedule({
        trace = {},
        tasks = null,
        executor = null,
        policyOverrides = {},
        controlInvariants = {},
        reason = 'auto_trigger'
    } = {}) {
        if (this._shuttingDown) {
            return { scheduled: false, reason: 'scheduler_shutting_down' };
        }
        const job = this.stateManager.createJob({
            trace,
            tasks,
            policyOverrides,
            controlInvariants,
            reason
        });

        // Prevent duplicate optimization jobs for the same trace signature while active/queued
        const existingDup = Array.from(this._activePromises.keys()).concat(this._queue.map(q => q.job.fingerprint));
        if (existingDup.filter(fp => fp === job.fingerprint).length > 0 && policyOverrides.allowDuplicate !== true) {
            this.stateManager.transitionJob(job.optimizationRunId, 'CANCELLED', { error: 'Duplicate active optimization job suppressed' });
            return { scheduled: false, reason: 'duplicate_optimization_suppressed', optimizationRunId: job.optimizationRunId };
        }

        this._queue.push({ job, executor });
        setImmediate(() => { this._pump(); });

        return {
            scheduled: true,
            optimizationRunId: job.optimizationRunId,
            jobId: job.optimizationRunId,
            reason
        };
    }

    async _pump() {
        if (this._draining || this._shuttingDown) return;
        this._draining = true;
        try {
            while (!this._shuttingDown && this._activePromises.size < this.maxConcurrent && this._queue.length > 0) {
                const entry = this._queue.shift();
                const { job, executor } = entry;
                const execFn = executor || this.optimizer?.defaultExecutor;
                if (typeof execFn !== 'function') {
                    this.stateManager.transitionJob(job.optimizationRunId, 'FAILED', { error: 'No executor bound for background optimization job' });
                    continue;
                }

                const runPromise = (async () => {
                    try {
                        const result = await this.optimizer.runOptimizationCycle({
                            trace: job.trace,
                            tasks: job.tasks,
                            executor: execFn,
                            controlInvariants: job.controlInvariants || {},
                            policyOverrides: job.policyOverrides || {},
                            sessionId: job.optimizationRunId,
                            optimizationRunId: job.optimizationRunId
                        });
                        this.stateManager.transitionJob(
                            job.optimizationRunId,
                            result?.experimentStatus === 'INVALID' ? 'INVALIDATED' : 'COMPLETED',
                            { result }
                        );
                    } catch (err) {
                        this.stateManager.transitionJob(job.optimizationRunId, 'FAILED', { error: err.message });
                    } finally {
                        this._activePromises.delete(job.fingerprint);
                        if (!this._shuttingDown && this._queue.length > 0) {
                            setImmediate(() => { this._pump(); });
                        }
                    }
                })();

                this._activePromises.set(job.fingerprint, { jobId: job.optimizationRunId, promise: runPromise });
            }
        } finally {
            this._draining = false;
        }
    }

    /**
     * Resume queued or mid-flight jobs persisted before a server crash or restart.
     */
    recoverInterruptedJobs({ executor = null, maxToRecover = 3 } = {}) {
        if (this._shuttingDown) return [];
        const candidates = this.stateManager.getRecoverableJobs({ includeDeadPidsOnly: false })
            .filter(j => !this._activePromises.has(j.fingerprint) && !this._queue.some(q => q.job.optimizationRunId === j.optimizationRunId))
            .slice(0, maxToRecover);

        const resumedIds = [];
        for (const job of candidates) {
            this.stateManager.transitionJob(job.optimizationRunId, 'QUEUED', {
                resumedAfterRestart: true,
                previousPid: job.pid
            });
            this._queue.push({ job, executor });
            resumedIds.push(job.optimizationRunId);
        }
        if (resumedIds.length > 0) {
            setImmediate(() => { this._pump(); });
        }
        return resumedIds;
    }

    getStatus() {
        return {
            shuttingDown: this._shuttingDown,
            queuedCount: this._queue.length,
            activeCount: this._activePromises.size,
            maxConcurrent: this.maxConcurrent,
            recentJobs: this.stateManager.listJobs(15)
        };
    }

    async shutdown({ timeoutMs = 5000 } = {}) {
        this._shuttingDown = true;
        // Mark still-queued items back to QUEUED on disk so they resume cleanly on next boot
        while (this._queue.length > 0) {
            const { job } = this._queue.shift();
            this.stateManager.transitionJob(job.optimizationRunId, 'QUEUED', { pausedOnShutdown: true });
        }
        const active = Array.from(this._activePromises.values()).map(x => x.promise);
        if (active.length > 0) {
            await Promise.race([
                Promise.allSettled(active),
                new Promise(r => setTimeout(r, timeoutMs))
            ]);
        }
        return { drained: true, remainingActive: this._activePromises.size };
    }
}

module.exports = {
    JOB_STATES,
    TERMINAL_JOB_STATES,
    VERIFICATION_STATES,
    resolveTraceVerification,
    ExecutionTraceCollector,
    HarnessTriggerPolicy,
    HarnessExecutionAdapter,
    HarnessOptimizationStateManager,
    BackgroundOptimizationScheduler,
    withProcessFileLock,
    atomicWriteJson,
    readJsonSafe
};
