/**
 * core/harness/ExperimentResourceController.js
 * Fair, Reproducible, Quota-Isolated Experiment Resource Engine (Phase 3 + Phase 11):
 * - QuotaStateSnapshot: point-in-time capture of ModelRouter RPM/TPM/RPD/cooldowns/key pool
 * - ProviderHealthMonitor: tracks HTTP 429/503/timeout rates & protects user quota headroom
 * - RetryPolicy: bounded backoff retry STRICTLY on the same pinned model (zero silent swap!)
 * - ExperimentInvalidationPolicy: detects model mismatch or asymmetric 429/503 interference and marks INVALID
 * - ExperimentResourceController: freezes complete control invariants & builds interleaved/randomized schedules
 */

const os = require('os');
const crypto = require('crypto');

function stableHash(obj) {
    const sortObj = (v) => {
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) return v.map(sortObj);
        const o = {};
        for (const k of Object.keys(v).sort()) o[k] = sortObj(v[k]);
        return o;
    };
    return crypto.createHash('sha256').update(JSON.stringify(sortObj(obj))).digest('hex').slice(0, 16);
}

/**
 * Deterministic PRNG (Mulberry32) so interleaved probe schedules are reproducible given `seed`.
 */
function createSeededRng(seedInput) {
    let h = 2166136261 >>> 0;
    const str = String(seedInput ?? 'harness2_seed');
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return function nextFloat() {
        h += 0x6D2B79F5;
        let t = Math.imul(h ^ (h >>> 15), 1 | h);
        t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

class QuotaStateSnapshot {
    static capture(modelRouter = null, poolKeys = []) {
        const ts = new Date().toISOString();
        if (!modelRouter) {
            return {
                timestamp: ts,
                available: true,
                rpm: { current: 0, limit: 60, percent: 0 },
                tpm: { current: 0, limit: 1000000, percent: 0 },
                rpd: { current: 0, limit: 1500, percent: 0 },
                inflightRequests: 0,
                maxInflight: 10,
                circuitBreakerTripped: false,
                cooldownModels: [],
                exhaustedKeyCount: 0,
                totalKeyCount: Array.isArray(poolKeys) ? poolKeys.length : 0
            };
        }
        const budget = typeof modelRouter.getBudgetStatus === 'function' ? modelRouter.getBudgetStatus() : {};
        const keys = Array.isArray(poolKeys) ? poolKeys.filter(Boolean) : [];
        let exhaustedKeyCount = 0;
        if (typeof modelRouter.isKeyExhausted === 'function') {
            exhaustedKeyCount = keys.filter(k => modelRouter.isKeyExhausted(k)).length;
        } else if (modelRouter.exhaustedKeys instanceof Map) {
            exhaustedKeyCount = modelRouter.exhaustedKeys.size;
        }
        return {
            timestamp: ts,
            available: !budget?.circuitBreaker?.tripped,
            rpm: budget.rpm || { current: 0, limit: 60, percent: 0 },
            tpm: budget.tpm || { current: 0, limit: 1000000, percent: 0 },
            rpd: budget.rpd || { current: 0, limit: 1500, percent: 0 },
            inflightRequests: budget?.scheduler?.inflightRequests || 0,
            maxInflight: budget?.scheduler?.maxInflight || 10,
            circuitBreakerTripped: Boolean(budget?.circuitBreaker?.tripped),
            cooldownModels: Array.isArray(budget?.circuitBreaker?.cooldownModels)
                ? budget.circuitBreaker.cooldownModels.map(c => c.model)
                : [],
            exhaustedKeyCount,
            totalKeyCount: keys.length
        };
    }

    static diff(before = {}, after = {}) {
        const beforeCooldowns = new Set(before.cooldownModels || []);
        const newCooldownModels = (after.cooldownModels || []).filter(m => !beforeCooldowns.has(m));
        return {
            rpmDelta: (after.rpm?.current || 0) - (before.rpm?.current || 0),
            rpdDelta: (after.rpd?.current || 0) - (before.rpd?.current || 0),
            newCooldownModels,
            newlyExhaustedKeys: Math.max(0, (after.exhaustedKeyCount || 0) - (before.exhaustedKeyCount || 0)),
            circuitBreakerActivated: !before.circuitBreakerTripped && Boolean(after.circuitBreakerTripped)
        };
    }
}

class ProviderHealthMonitor {
    constructor(options = {}) {
        this.windowMs = Number(options.windowMs || 180000);
        this.maxUserQuotaSharePercent = Number(options.maxUserQuotaSharePercent || 70);
        this.maxRpdPercentForBg = Number(options.maxRpdPercentForBg || 80);
        this.maxInfraErrorRate = Number(options.maxInfraErrorRate || 0.35);
        this._events = [];
    }

    recordOutcome({ provider = 'gemini', model = '', statusCode = 200, isInfra = false, latencyMs = 0, candidateId = '' } = {}) {
        const now = Date.now();
        this._events.push({
            ts: now,
            provider,
            model,
            statusCode: Number(statusCode || (isInfra ? 429 : 200)),
            isInfra: Boolean(isInfra || statusCode === 429 || statusCode === 503),
            latencyMs: Number(latencyMs || 0),
            candidateId
        });
        this._prune(now);
    }

    _prune(now = Date.now()) {
        const cutoff = now - this.windowMs;
        while (this._events.length > 0 && this._events[0].ts < cutoff) {
            this._events.shift();
        }
        if (this._events.length > 500) {
            this._events.splice(0, this._events.length - 500);
        }
    }

    getHealthSummary(modelFilter = null) {
        this._prune();
        const subset = modelFilter ? this._events.filter(e => e.model === modelFilter) : this._events;
        const total = subset.length;
        const count429 = subset.filter(e => e.statusCode === 429).length;
        const count503 = subset.filter(e => e.statusCode === 503).length;
        const infraCount = subset.filter(e => e.isInfra).length;
        const infraErrorRate = total > 0 ? infraCount / total : 0;
        const avgLatencyMs = total > 0 ? Math.round(subset.reduce((s, e) => s + e.latencyMs, 0) / total) : 0;
        return {
            sampleSize: total,
            count429,
            count503,
            infraCount,
            infraErrorRate: Math.round(infraErrorRate * 10000) / 10000,
            avgLatencyMs,
            healthy: total < 3 || infraErrorRate <= this.maxInfraErrorRate
        };
    }

    /**
     * Protect user API capacity: background experiments defer when RPM/RPD utilization or error rate exceeds threshold.
     */
    canRunBackgroundWork(modelRouter = null, pinnedModel = '') {
        const snap = QuotaStateSnapshot.capture(modelRouter);
        if (snap.circuitBreakerTripped) {
            return { allowed: false, reason: 'circuit_breaker_tripped', snapshot: snap };
        }
        if ((snap.rpm?.percent || 0) >= this.maxUserQuotaSharePercent) {
            return { allowed: false, reason: `rpm_saturated_${snap.rpm.percent}pct`, snapshot: snap };
        }
        if ((snap.rpd?.percent || 0) >= this.maxRpdPercentForBg) {
            return { allowed: false, reason: `rpd_budget_reserved_${snap.rpd.percent}pct`, snapshot: snap };
        }
        if (pinnedModel && snap.cooldownModels.includes(pinnedModel)) {
            return { allowed: false, reason: `pinned_model_in_cooldown_${pinnedModel}`, snapshot: snap };
        }
        const summary = this.getHealthSummary(pinnedModel || null);
        if (!summary.healthy) {
            return { allowed: false, reason: `provider_infra_error_rate_${summary.infraErrorRate}`, snapshot: snap, health: summary };
        }
        return { allowed: true, reason: 'healthy', snapshot: snap, health: summary };
    }

    async waitForRecovery({ modelRouter = null, pinnedModel = '', maxWaitMs = 15000, checkIntervalMs = 500 } = {}) {
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
            const check = this.canRunBackgroundWork(modelRouter, pinnedModel);
            if (check.allowed) return { recovered: true, ...check };
            const step = Math.min(checkIntervalMs, Math.max(50, deadline - Date.now()));
            await new Promise(r => setTimeout(r, step));
        }
        return { recovered: false, ...this.canRunBackgroundWork(modelRouter, pinnedModel) };
    }
}

class RetryPolicy {
    constructor(options = {}) {
        this.maxRetries = Math.max(0, Number(options.maxRetries ?? 2));
        this.baseDelayMs = Math.max(50, Number(options.baseDelayMs ?? 1200));
        this.maxDelayMs = Math.max(this.baseDelayMs, Number(options.maxDelayMs ?? 12000));
        this.allowModelFallback = false; // HARD INVARIANT: pinned experiment units never silently change models!
    }

    static classifyInfraFailure(execOut = {}) {
        const status = Number(execOut.httpStatus || execOut.statusCode || 0);
        const statusStr = String(execOut.status || '');
        const errJoined = [
            execOut.error || '',
            ...(Array.isArray(execOut.errors) ? execOut.errors : []),
            execOut.infraFailureReason || ''
        ].join(' | ');

        if (execOut.infraFailure === true) {
            return {
                isInfra: true,
                httpStatus: status || 429,
                reason: execOut.infraFailureReason || (status === 503 ? 'PROVIDER_OVERLOAD_503' : 'QUOTA_429')
            };
        }
        if (status === 429 || /\b429\b|quota[_ ]?(?:waiting|exceeded|exhausted)|resource has been exhausted|rate[_ ]?limit/i.test(errJoined + ' ' + statusStr)) {
            return { isInfra: true, httpStatus: 429, reason: 'QUOTA_429' };
        }
        if (status === 503 || /\b503\b|service unavailable|overloaded|high load/i.test(errJoined + ' ' + statusStr)) {
            return { isInfra: true, httpStatus: 503, reason: 'OVERLOAD_503' };
        }
        if (execOut.timedOut === true || (execOut.success === false && /\b(?:timeout|timed out)\b/i.test(errJoined)) || /\b(?:etimedout|econnreset|econnrefused|fetch failed|aborted)\b/i.test(errJoined)) {
            return { isInfra: true, httpStatus: status || 504, reason: 'NETWORK_OR_TIMEOUT' };
        }
        return { isInfra: false, httpStatus: status || 200, reason: null };
    }

    computeDelayMs(attemptIndex, seed = null) {
        const exp = Math.min(this.maxDelayMs, this.baseDelayMs * Math.pow(2, attemptIndex));
        const jitterRand = seed ? createSeededRng(`${seed}_${attemptIndex}`)() : Math.random();
        return Math.round(exp * (0.85 + jitterRand * 0.3));
    }

    toMetadata() {
        return {
            maxRetries: this.maxRetries,
            baseDelayMs: this.baseDelayMs,
            maxDelayMs: this.maxDelayMs,
            allowModelFallback: this.allowModelFallback
        };
    }
}

class ExperimentInvalidationPolicy {
    constructor(options = {}) {
        this.maxInfraAsymmetry = Number(options.maxInfraAsymmetry ?? 0.15);
        this.maxTotalInfraRate = Number(options.maxTotalInfraRate ?? 0.25);
        this.enforceStrictModelPin = options.enforceStrictModelPin !== false;
        this.enforceProviderPin = options.enforceProviderPin !== false;
    }

    /**
     * Evaluate whether a completed probe matrix was fair & free of asymmetric quota/503/model-drift distortion.
     */
    evaluateFairness({ byCandidate = {}, frozenControls = {}, quotaBefore = null, quotaAfter = null } = {}) {
        const reasons = [];
        const perCandidateStats = {};
        let totalUnits = 0;
        let totalInfraUnits = 0;
        let modelDriftCount = 0;
        let providerDriftCount = 0;

        const pinnedModel = frozenControls.model;
        const pinnedProvider = frozenControls.provider;

        for (const [cid, data] of Object.entries(byCandidate)) {
            const units = Array.isArray(data?.pairs) ? data.pairs.map(p => p.executionResult) : [];
            const n = Math.max(1, units.length);
            let infraErrors = 0;
            let cognitiveErrors = 0;
            const actualModels = new Set();
            const actualProviders = new Set();

            for (const u of units) {
                totalUnits++;
                if (u.modelUsed) actualModels.add(u.modelUsed);
                if (u.provider) actualProviders.add(u.provider);

                if (this.enforceStrictModelPin && pinnedModel && u.modelUsed && u.modelUsed !== pinnedModel) {
                    modelDriftCount++;
                }
                if (this.enforceProviderPin && pinnedProvider && u.provider && u.provider !== pinnedProvider) {
                    providerDriftCount++;
                }
                const cls = RetryPolicy.classifyInfraFailure(u);
                if (cls.isInfra) {
                    infraErrors++;
                    totalInfraUnits++;
                } else if (!u.success || (Array.isArray(u.errors) && u.errors.length > 0)) {
                    cognitiveErrors++;
                }
            }

            perCandidateStats[cid] = {
                units: units.length,
                infraErrors,
                infraRate: Math.round((infraErrors / n) * 10000) / 10000,
                cognitiveErrors,
                actualModels: Array.from(actualModels),
                actualProviders: Array.from(actualProviders)
            };
        }

        if (modelDriftCount > 0) {
            reasons.push(`Model drift detected across ${modelDriftCount} unit(s): pinned [${pinnedModel}] was substituted`);
        }
        if (providerDriftCount > 0) {
            reasons.push(`Provider drift detected across ${providerDriftCount} unit(s): pinned [${pinnedProvider}] changed`);
        }

        const totalInfraRate = totalUnits > 0 ? totalInfraUnits / totalUnits : 0;
        if (totalInfraRate > this.maxTotalInfraRate) {
            reasons.push(`Total infra/429/503 rate (${(totalInfraRate * 100).toFixed(1)}%) exceeded ceiling (${(this.maxTotalInfraRate * 100).toFixed(1)}%)`);
        }

        const infraRates = Object.values(perCandidateStats).map(s => s.infraRate);
        const maxInfra = infraRates.length > 0 ? Math.max(...infraRates) : 0;
        const minInfra = infraRates.length > 0 ? Math.min(...infraRates) : 0;
        const infraSpread = maxInfra - minInfra;
        if (infraSpread > this.maxInfraAsymmetry) {
            reasons.push(`Asymmetric infra failure bias (${(infraSpread * 100).toFixed(1)}% spread across baseline vs candidates > ${(this.maxInfraAsymmetry * 100).toFixed(1)}%)`);
        }

        const baseStats = perCandidateStats.baseline;
        if (baseStats && baseStats.units > 0 && baseStats.infraErrors === baseStats.units) {
            reasons.push('Baseline suffered 100% infra failures — impossible to compare validly');
        }

        if (quotaBefore && quotaAfter) {
            const qDiff = QuotaStateSnapshot.diff(quotaBefore, quotaAfter);
            if (qDiff.circuitBreakerActivated) {
                reasons.push('ModelRouter global circuit breaker tripped mid-experiment');
            }
        }

        const valid = reasons.length === 0;
        const fairnessScore = Math.max(0, Math.round((1 - Math.min(1, infraSpread * 2 + totalInfraRate + (modelDriftCount > 0 ? 0.5 : 0))) * 10000) / 10000);

        return {
            valid,
            status: valid ? 'VALID' : 'INVALID',
            fairnessScore,
            infraSpread: Math.round(infraSpread * 10000) / 10000,
            totalInfraRate: Math.round(totalInfraRate * 10000) / 10000,
            modelDriftCount,
            providerDriftCount,
            perCandidateStats,
            reasons
        };
    }
}

class ExperimentResourceController {
    constructor(options = {}) {
        this.modelRouter = options.modelRouter || null;
        this.healthMonitor = options.healthMonitor || new ProviderHealthMonitor(options.healthOptions || {});
        this.retryPolicy = options.retryPolicy instanceof RetryPolicy
            ? options.retryPolicy
            : new RetryPolicy(options.retryPolicy || {});
        this.invalidationPolicy = options.invalidationPolicy instanceof ExperimentInvalidationPolicy
            ? options.invalidationPolicy
            : new ExperimentInvalidationPolicy(options.invalidationPolicy || {});
    }

    freezeControlInvariants(controlInvariants = {}, configs = [], tasks = [], opts = {}) {
        const model = controlInvariants.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash';
        const provider = controlInvariants.provider
            || (Boolean(controlInvariants.useCustomAi) ? 'custom_ai' : 'google_gemini');
        const samplingParams = {
            temperature: Number(controlInvariants.temperature ?? controlInvariants.samplingParams?.temperature ?? 0.3),
            topP: controlInvariants.samplingParams?.topP ?? null,
            thinkingLevel: controlInvariants.thinkingLevel || controlInvariants.samplingParams?.thinkingLevel || 'LOW'
        };
        const apiConfig = {
            baseUrl: controlInvariants.apiConfig?.baseUrl || (provider === 'google_gemini' ? 'generativelanguage.googleapis.com' : 'custom'),
            useCustomAi: Boolean(controlInvariants.useCustomAi)
        };
        const systemEnvironment = {
            platform: os.platform(),
            nodeVersion: process.version,
            cwd: opts.baseDir || process.cwd()
        };
        const cachePolicy = String(controlInvariants.cachePolicy || 'bypass_for_probes');
        const promptVersion = String(controlInvariants.promptVersion || opts.promptVersion || 'v10_adaptive');
        const toolVersion = String(controlInvariants.toolVersion || opts.toolVersion || 'v10_tool_exec');
        const seed = String(controlInvariants.seed || opts.sessionId || `exp_${Date.now()}`);

        return Object.freeze({
            experimentId: String(controlInvariants.experimentId || `exp_${stableHash({ seed, model, tasks: tasks.map(t => t.id) })}`),
            optimizationRunId: controlInvariants.optimizationRunId || null,
            model,
            modelVersion: String(controlInvariants.modelVersion || model),
            provider,
            apiConfig: Object.freeze(apiConfig),
            apiConfigChecksum: stableHash({ model, provider, apiConfig, samplingParams }),
            toolBudget: Number(controlInvariants.toolBudget || controlInvariants.maxToolIterations || 10),
            maxToolIterations: Number(controlInvariants.maxToolIterations || controlInvariants.toolBudget || 10),
            timeoutMs: Number(controlInvariants.timeoutMs || 120000),
            runsPerTask: Math.max(1, Number(controlInvariants.runsPerTask || 2)),
            temperature: samplingParams.temperature,
            samplingParams: Object.freeze(samplingParams),
            cachePolicy,
            concurrency: Number(opts.maxConcurrency || controlInvariants.concurrency || 2),
            retryPolicy: Object.freeze(this.retryPolicy.toMetadata()),
            promptVersion,
            toolVersion,
            systemEnvironmentChecksum: stableHash(systemEnvironment),
            taskSetChecksum: stableHash(tasks.map(t => ({ id: t.id, prompt: String(t.prompt || t.task || '').slice(0, 500) }))),
            strictPinnedModel: controlInvariants.strictPinnedModel !== false,
            interleavedSchedule: controlInvariants.interleavedSchedule !== false,
            seed
        });
    }

    /**
     * Build interleaved + deterministically randomized unit order so baseline & candidates share identical quota windows.
     */
    buildInterleavedSchedule(configs = [], tasks = [], runsPerTask = 2, opts = {}) {
        const randomize = opts.randomize !== false;
        const rng = createSeededRng(opts.seed || 'schedule_seed');
        const cids = configs.map(c => c.candidateId || c.version || 'baseline');
        const schedule = [];

        for (let r = 0; r < runsPerTask; r++) {
            for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
                const task = tasks[tIdx];
                // Balanced Latin rotation + optional deterministic Fisher-Yates shuffle within the task/run slice
                const offset = (tIdx + r) % Math.max(1, cids.length);
                const slice = cids.slice(offset).concat(cids.slice(0, offset));
                if (randomize && slice.length > 2) {
                    for (let i = slice.length - 1; i > 0; i--) {
                        const j = Math.floor(rng() * (i + 1));
                        [slice[i], slice[j]] = [slice[j], slice[i]];
                    }
                }
                for (let orderIdx = 0; orderIdx < slice.length; orderIdx++) {
                    const cid = slice[orderIdx];
                    schedule.push({
                        unitKey: `${cid}::${task.id}::r${r}`,
                        cid,
                        task,
                        runIndex: r,
                        schedulePosition: schedule.length
                    });
                }
            }
        }
        return schedule;
    }

    /**
     * Execute one probe unit under pinned model + RetryPolicy, returning full telemetry & infra classification.
     */
    async executeUnitWithRetry(executor, execEnv, task, runIndex, seed = '') {
        const retryMeta = this.retryPolicy;
        let lastOut = null;
        let attempts = 0;

        for (let attempt = 0; attempt <= retryMeta.maxRetries; attempt++) {
            attempts++;
            const t0 = Date.now();
            const startTimestamp = new Date(t0).toISOString();
            try {
                const rawOut = await executor(execEnv, task, runIndex);
                const endTimestamp = new Date().toISOString();
                const infra = RetryPolicy.classifyInfraFailure(rawOut || {});
                const actualModel = rawOut?.modelUsed || rawOut?.model || execEnv.controlInvariants.model;
                const actualProvider = rawOut?.provider || execEnv.controlInvariants.provider;

                this.healthMonitor.recordOutcome({
                    provider: actualProvider,
                    model: actualModel,
                    statusCode: infra.httpStatus,
                    isInfra: infra.isInfra,
                    latencyMs: Number(rawOut?.latencyMs ?? (Date.now() - t0)),
                    candidateId: execEnv.candidateId
                });

                lastOut = {
                    ...(rawOut || {}),
                    startTimestamp: rawOut?.startTimestamp || startTimestamp,
                    endTimestamp: rawOut?.endTimestamp || endTimestamp,
                    attempts,
                    modelUsed: actualModel,
                    provider: actualProvider,
                    infraFailure: infra.isInfra,
                    infraFailureReason: infra.reason,
                    httpStatus: infra.httpStatus
                };

                if (!infra.isInfra || attempt >= retryMeta.maxRetries) {
                    return lastOut;
                }
            } catch (err) {
                const endTimestamp = new Date().toISOString();
                const infra = RetryPolicy.classifyInfraFailure({ error: err.message });
                this.healthMonitor.recordOutcome({
                    provider: execEnv.controlInvariants.provider,
                    model: execEnv.controlInvariants.model,
                    statusCode: infra.httpStatus,
                    isInfra: infra.isInfra,
                    latencyMs: Date.now() - t0,
                    candidateId: execEnv.candidateId
                });
                lastOut = {
                    success: false,
                    output: '',
                    error: err.message,
                    errors: [err.message],
                    startTimestamp,
                    endTimestamp,
                    latencyMs: Date.now() - t0,
                    attempts,
                    modelUsed: execEnv.controlInvariants.model,
                    provider: execEnv.controlInvariants.provider,
                    infraFailure: infra.isInfra,
                    infraFailureReason: infra.reason || 'EXECUTION_EXCEPTION',
                    httpStatus: infra.httpStatus,
                    tokenUsage: { totalTokens: 0 },
                    toolCalls: [],
                    evidence: []
                };
                if (!infra.isInfra || attempt >= retryMeta.maxRetries) {
                    return lastOut;
                }
            }

            const delayMs = retryMeta.computeDelayMs(attempt, seed);
            await new Promise(r => setTimeout(r, delayMs));
        }

        return lastOut;
    }
}

module.exports = {
    QuotaStateSnapshot,
    ProviderHealthMonitor,
    RetryPolicy,
    ExperimentInvalidationPolicy,
    ExperimentResourceController,
    stableHash,
    createSeededRng
};
