/**
 * ModelRouter.js - Centralized Model Registry, Proactive Quota-Aware Scheduler and Dynamic Routing Engine
 * Cyber Agent Pro v4.5 Enterprise
 */

class ModelRouter {
    constructor(customConfig = {}) {
        this.defaultModel = customConfig.defaultModel || process.env.GEMINI_MODEL || 'gemini-3.5-flash';

        // Unified Model Registry with Distinct Tiers (v8.4 Fix: FAST tier MUST stay on fast -lite bucket, NEVER overwritten by STANDARD defaultModel!)
        this.registry = {
            FAST: customConfig.FAST || process.env.GEMINI_MODEL_FAST || 'gemini-3.5-flash-lite',
            STANDARD: customConfig.STANDARD || customConfig.defaultModel || process.env.GEMINI_MODEL_STANDARD || this.defaultModel,
            REASONING: customConfig.REASONING || process.env.GEMINI_MODEL_HEAVY || 'gemini-3.6-flash',
            FALLBACK_POOL: [
                'gemini-3.5-flash',
                'gemini-3.6-flash',
                'gemini-3-flash-preview',
                'gemini-3.5-flash-lite',
                'gemini-3.1-flash-lite-preview',
                'gemini-3.1-flash-lite',
                'gemini-flash-lite-latest'
            ],
            ...customConfig
        };

        // Budget & Quota Thresholds (RPM: Requests Per Minute, TPM: Tokens Per Minute, RPD: Requests Per Day)
        this.limits = {
            maxRPM: customConfig.maxRPM || 60,
            maxTPM: customConfig.maxTPM || 1000000,
            maxRPD: customConfig.maxRPD || 1500
        };

        // Sliding window data
        this.requestTimestamps = [];
        this.tokenUsage = [];
        this.dailyRequests = [];

        // Circuit Breaker & Quota Tracking
        this.modelCooldowns = new Map(); // modelName -> cooldownUntilTimestamp
        this.exhaustedKeys = new Map(); // keyId -> resetTimestamp (Daily Quota Guard)
        this.globalCooldownUntil = 0;

        // PROACTIVE PRE-DISPATCH SCHEDULER & CONCURRENCY THROTTLE
        this.inflightRequests = 0;
        this.maxInflight = customConfig.maxInflight || 10;
        this.activeSlots = new Map(); // slotId -> { timestamp, model }
        this.slotCounter = 0;
        this.dispatchQueue = [];
        this.schedulerTimer = null;

        // Usage and fallback tracking
        this.dispatchLog = [];
    }

    /**
     * Clean sliding window logs
     */
    cleanSlidingWindows() {
        const now = Date.now();
        const oneMinuteAgo = now - 60000;
        const oneDayAgo = now - 86400000;

        this.requestTimestamps = this.requestTimestamps.filter(t => t > oneMinuteAgo);
        this.tokenUsage = this.tokenUsage.filter(entry => entry.timestamp > oneMinuteAgo);
        this.dailyRequests = this.dailyRequests.filter(t => t > oneDayAgo);

        // Clean expired model cooldowns
        for (const [model, cooldownUntil] of this.modelCooldowns.entries()) {
            if (now >= cooldownUntil) {
                this.modelCooldowns.delete(model);
            }
        }

        // Tự động giải phóng các slot đang bay bị treo (stale inflight slots) vượt quá maxDuration của request (Fix Lỗi C)
        for (const [sId, sInfo] of this.activeSlots.entries()) {
            const slotLifetime = sInfo.maxDuration || 90000;
            if (now - sInfo.timestamp > slotLifetime) {
                console.warn(`⏳ [ModelRouter] Giải phóng slot treo [${sId}] sau ${Math.round((now - sInfo.timestamp)/1000)}s (> ${Math.round(slotLifetime/1000)}s)`);
                this.cancelDispatchSlot(sId);
            }
        }
        this.inflightRequests = this.activeSlots.size;
    }

    /**
     * Check if an API call can be safely dispatched immediately without violating quotas
     */
    _canDispatchNow(estimatedTokens = 1200) {
        this.cleanSlidingWindows();

        // 1. Circuit Breaker tripped
        if (this.isCircuitBreakerTripped()) return false;

        // 2. Max Inflight Concurrency
        if (this.inflightRequests >= this.maxInflight) return false;

        // 3. RPM Limit
        if (this.requestTimestamps.length >= this.limits.maxRPM) return false;

        // 4. RPD Limit (Fix for Lỗi 3)
        if (this.dailyRequests.length >= this.limits.maxRPD) return false;

        // 5. TPM Limit
        const currentTPM = this.tokenUsage.reduce((s, x) => s + (x.tokens || 0), 0);
        if (currentTPM + estimatedTokens > this.limits.maxTPM) return false;

        return true;
    }

    /**
     * Pre-reserve slot and budget in counters upon slot grant (Fix for Lỗi 3 & Lỗi C)
     */
    _reserveSlot(slotId, model, estimatedTokens = 1200, maxDuration = 300000) {
        const now = Date.now();
        this.activeSlots.set(slotId, {
            timestamp: now,
            model,
            estimatedTokens,
            maxDuration: Math.max(maxDuration || 90000, 90000)
        });
        this.inflightRequests = this.activeSlots.size;

        // Pre-reserve request count in RPM & RPD counters immediately
        this.requestTimestamps.push(now);
        this.dailyRequests.push(now);

        // Pre-reserve estimated tokens in TPM counter immediately
        this.tokenUsage.push({
            timestamp: now,
            tokens: estimatedTokens,
            slotId,
            isReserved: true
        });
    }

    /**
     * Cancel slot and reclaim pre-reserved budgets if request is cancelled or fails before dispatch
     */
    cancelDispatchSlot(slotId) {
        if (!slotId || !this.activeSlots.has(slotId)) return;
        const slot = this.activeSlots.get(slotId);
        this.activeSlots.delete(slotId);
        this.inflightRequests = this.activeSlots.size;

        // Reclaim pre-reserved request and token budgets
        const tokenIdx = this.tokenUsage.findIndex(e => e.slotId === slotId);
        if (tokenIdx !== -1) {
            this.tokenUsage.splice(tokenIdx, 1);
        }
        const reqIdx = this.requestTimestamps.indexOf(slot.timestamp);
        if (reqIdx !== -1) {
            this.requestTimestamps.splice(reqIdx, 1);
        }
        const dailyIdx = this.dailyRequests.indexOf(slot.timestamp);
        if (dailyIdx !== -1) {
            this.dailyRequests.splice(dailyIdx, 1);
        }
        this._drainDispatchQueue();
    }

    /**
     * PROACTIVE TOKEN-BUCKET SCHEDULER:
     * Pre-reserves slot and budget BEFORE dispatching to prevent 429 rate limit spikes under concurrency.
     */
    async acquireDispatchSlot(optionsOrModel = {}, estimatedTokensArg = 1200, timeoutArg = 10000, extraOptions = {}) {
        let options = {};
        if (typeof optionsOrModel === 'string') {
            options = {
                model: optionsOrModel,
                estimatedTokens: estimatedTokensArg,
                timeout: timeoutArg,
                ...(typeof extraOptions === 'object' ? extraOptions : {})
            };
        } else if (optionsOrModel && typeof optionsOrModel === 'object') {
            options = { ...optionsOrModel };
        }

        const {
            estimatedTokens = 1200,
            model = this.defaultModel,
            priority = 1,
            timeout = options.timeout || this.config?.slotTimeout || 30000,
            maxDuration = 300000 // 5 phút mặc định, tương thích với các tác vụ dài hạn
        } = options;

        const startTime = Date.now();
        const slotId = `slot_${++this.slotCounter}_${startTime}`;

        return new Promise((resolve) => {
            const queueItem = {
                slotId,
                resolve,
                estimatedTokens,
                model,
                priority,
                startTime,
                maxDuration,
                timeoutTimer: null
            };

            // If the requested model is in cooldown, check if we can switch to a viable fallback immediately
            let targetModel = model;
            if (!this.isModelAvailable(targetModel)) {
                const alt = this.getFallbackModel(targetModel, 1);
                if (alt && this.isModelAvailable(alt)) {
                    targetModel = alt;
                }
            }

            // Immediate slot allocation if under limits
            if (this._canDispatchNow(estimatedTokens)) {
                this._reserveSlot(slotId, targetModel, estimatedTokens, maxDuration);
                return resolve({ granted: true, waitedMs: 0, immediate: true, slotId, model: targetModel });
            }

            // Otherwise, enqueue and schedule orderly drainage
            queueItem.timeoutTimer = setTimeout(() => {
                this._removeFromQueue(queueItem);
                
                // V2: Không tự cấp slot cưỡng bức nếu đang vi phạm quota.
                // Thử tìm model fallback còn quota trước:
                const viableFallback = this.getFallbackModel(targetModel, 1);
                if (viableFallback && this.isModelAvailable(viableFallback) && this._canDispatchNow(estimatedTokens)) {
                    console.log(`🔄 [QuotaScheduler V2] Queue wait completed: Điều tuyến sang model khả dụng [${viableFallback}]`);
                    this._reserveSlot(slotId, viableFallback, estimatedTokens, maxDuration);
                    return resolve({ granted: true, waitedMs: Date.now() - startTime, model: viableFallback, slotId });
                }

                // Nếu tất cả model đều kẹt quota, từ chối cấp slot cưỡng bức để bảo vệ hạn mức RPM/TPM/RPD
                console.warn(`⏳ [QuotaScheduler V2] Queue wait timeout (${timeout}ms). Giữ vững kỷ luật quota, hoãn slot.`);
                resolve({ granted: false, waitedMs: Date.now() - startTime, quotaDeferred: true, slotId });
            }, timeout);

            this.dispatchQueue.push(queueItem);
            this.dispatchQueue.sort((a, b) => (b.priority - a.priority) || (a.startTime - b.startTime));
            this._scheduleNextDrain();
        });
    }

    _scheduleNextDrain() {
        if (this.schedulerTimer || this.dispatchQueue.length === 0) return;

        this.cleanSlidingWindows();
        const oldestTs = this.requestTimestamps[0] || Date.now();
        const timeUntilWindowSlot = Math.max(100, (oldestTs + 60000) - Date.now() + 50);

        this.schedulerTimer = setTimeout(() => {
            this.schedulerTimer = null;
            this._drainDispatchQueue();
        }, Math.min(timeUntilWindowSlot, 1000));
        if (this.schedulerTimer && typeof this.schedulerTimer.unref === 'function') {
            this.schedulerTimer.unref();
        }
    }

    _drainDispatchQueue() {
        while (this.dispatchQueue.length > 0) {
            const nextItem = this.dispatchQueue[0];
            if (this._canDispatchNow(nextItem.estimatedTokens)) {
                let targetModel = nextItem.model;
                if (!this.isModelAvailable(targetModel)) {
                    const fallback = this.getFallbackModel(targetModel, 1);
                    if (fallback && this.isModelAvailable(fallback)) {
                        console.log(`🔄 [ModelRouter QueueDrain] Model [${targetModel}] bị phạt 429, tự động chuyển sang fallback [${fallback}]`);
                        targetModel = fallback;
                    } else {
                        // Cả model chính và fallback đều tạm thời unavailable, hoãn chu kỳ xả queue tiếp theo
                        this._scheduleNextDrain();
                        break;
                    }
                }
                this.dispatchQueue.shift();
                if (nextItem.timeoutTimer) clearTimeout(nextItem.timeoutTimer);
                this._reserveSlot(nextItem.slotId, targetModel, nextItem.estimatedTokens, nextItem.maxDuration);
                nextItem.resolve({ granted: true, waitedMs: Date.now() - nextItem.startTime, immediate: false, slotId: nextItem.slotId, model: targetModel });
            } else {
                this._scheduleNextDrain();
                break;
            }
        }
    }

    _removeFromQueue(item) {
        const idx = this.dispatchQueue.indexOf(item);
        if (idx !== -1) this.dispatchQueue.splice(idx, 1);
    }

    /**
     * Release slot upon API completion and reconcile actual tokens (Fix for Lỗi 3)
     */
    releaseDispatchSlot(actualTokens = 1000, model = '', slotId = null) {
        let targetSlotId = slotId;
        let removedSlot = null;
        if (targetSlotId) {
            // Đối chiếu chính xác slotId: Nếu slotId được truyền vào thì BẮT BUỘC phải tìm đúng slotId
            if (this.activeSlots.has(targetSlotId)) {
                removedSlot = this.activeSlots.get(targetSlotId);
                this.activeSlots.delete(targetSlotId);
            } else {
                // slotId không tồn tại hoặc đã được giải phóng -> TUYỆT ĐỐI KHÔNG giải phóng nhầm slot của request khác!
                this._drainDispatchQueue();
                return;
            }
        } else if (this.activeSlots.size > 0) {
            // Chỉ fallback lấy slot lâu nhất khi caller là legacy code không truyền slotId (slotId == null)
            targetSlotId = this.activeSlots.keys().next().value;
            if (targetSlotId) {
                removedSlot = this.activeSlots.get(targetSlotId);
                this.activeSlots.delete(targetSlotId);
            }
        }
        this.inflightRequests = this.activeSlots.size;

        // Reconcile pre-reserved tokens with actual tokens
        let reconciled = false;
        if (targetSlotId) {
            const entry = this.tokenUsage.find(e => e.slotId === targetSlotId);
            if (entry) {
                entry.tokens = actualTokens;
                entry.isReserved = false;
                reconciled = true;
            }
        }
        if (!reconciled) {
            this.recordUsage(actualTokens, model);
        }

        this._drainDispatchQueue();
    }

    /**
     * Record successful API call tokens and request count
     */
    recordUsage(estimatedTokens = 1000, model = '') {
        this.cleanSlidingWindows();
        const now = Date.now();
        this.requestTimestamps.push(now);
        this.dailyRequests.push(now);
        this.tokenUsage.push({ timestamp: now, tokens: estimatedTokens });
    }

    /**
     * Check if a specific model is currently available (not in cooldown)
     * Supports granular per-key cooldown to prevent blocking other workers
     */
    isModelAvailable(model, apiKey = '') {
        if (!model) return false;
        const now = Date.now();
        if (apiKey) {
            const keyId = apiKey.slice(-6);
            const keyCooldown = this.modelCooldowns.get(`${model}:${keyId}`);
            if (keyCooldown && now < keyCooldown) {
                return false;
            }
        }
        const cooldownUntil = this.modelCooldowns.get(model);
        if (cooldownUntil && now < cooldownUntil) {
            return false;
        }
        return true;
    }

    /**
     * Record a granular per-(model, apiKey) cooldown without poisoning the key for other models
     */
    recordModelKeyCooldown(model, apiKey = '', durationMs = 120000) {
        if (!model) return;
        const until = Date.now() + Math.max(1000, durationMs);
        if (apiKey) {
            const keyId = apiKey.slice(-6);
            this.modelCooldowns.set(`${model}:${keyId}`, until);
        } else {
            this.modelCooldowns.set(model, until);
        }
    }

    /**
     * Check if global circuit breaker is active
     */
    isCircuitBreakerTripped() {
        return Date.now() < this.globalCooldownUntil;
    }

    get quotas() {
        return this.limits;
    }

    
    /**
     * P0 Granular API Error Classifier
     */
    classifyApiError(error, statusCode = null, headers = {}) {
        const status = statusCode || error?.status || error?.statusCode || null;
        const text = typeof error === 'string' ? error : (error?.message || error?.error?.message || JSON.stringify(error || ''));
        const t = text.toLowerCase();

        if (status === 429) {
            if (/quota exceeded|resource[_\s]+(?:has[_\s]+been[_\s]+)?exhausted|daily|per-day|daily limit|rate_limit_exceeded.*day/i.test(t)) {
                return 'DAILY_QUOTA_EXHAUSTED';
            }
            if (/tokens per minute|tpm|token quota/i.test(t)) {
                return 'RATE_LIMIT_TPM';
            }
            return 'RATE_LIMIT_RPM';
        }

        if (status === 503) {
            if (/overloaded|capacity|high load/i.test(t)) {
                return 'PROVIDER_OVERLOADED';
            }
            return 'SERVER_ERROR';
        }

        if (status === 500 || status === 502 || status === 504) {
            return 'SERVER_ERROR';
        }

        if (status === 400) return 'INVALID_REQUEST';
        if (status === 401) return 'UNAUTHORIZED';
        if (status === 403) return 'FORBIDDEN';
        if (status === 404 || /model not found|unsupported model/i.test(t)) return 'MODEL_UNAVAILABLE';

        if (/etimedout|esockettimedout|timeout|quá thời gian/i.test(t)) return 'NETWORK_TIMEOUT';
        if (/econnreset|econnrefused|connection reset/i.test(t)) return 'CONNECTION_RESET';

        return 'UNKNOWN';
    }

    /**
     * Mark an API key as daily quota exhausted
     */
    markKeyExhausted(apiKey, resetTimestamp = null) {
        if (!apiKey) return;
        const keyId = apiKey.slice(-6);
        const resetAt = resetTimestamp || (Date.now() + 24 * 3600 * 1000);
        this.exhaustedKeys.set(keyId, resetAt);
    }

    /**
     * Check if an API key has exhausted its daily quota
     */
    isKeyExhausted(apiKey) {
        if (!apiKey) return false;
        const keyId = apiKey.slice(-6);
        const resetAt = this.exhaustedKeys.get(keyId);
        if (!resetAt) return false;
        if (Date.now() >= resetAt) {
            this.exhaustedKeys.delete(keyId);
            return false;
        }
        return true;
    }

    /**
     * Get next available API key from pool that is NOT daily-exhausted (and optionally available for targetModel)
     */
    getNextViableKey(apiKeys = [], startIndex = 0, targetModel = '') {
        if (!Array.isArray(apiKeys) || apiKeys.length === 0) return null;
        // Pass 1: Prefer a key that is both globally viable AND not in per-(model, key) cooldown for targetModel
        if (targetModel) {
            for (let i = 0; i < apiKeys.length; i++) {
                const idx = (startIndex + i) % apiKeys.length;
                const candidate = apiKeys[idx];
                if (!this.isKeyExhausted(candidate) && this.isModelAvailable(targetModel, candidate)) {
                    return { key: candidate, index: idx };
                }
            }
        }
        // Pass 2: Fallback to any key not globally exhausted across all models
        for (let i = 0; i < apiKeys.length; i++) {
            const idx = (startIndex + i) % apiKeys.length;
            const candidate = apiKeys[idx];
            if (!this.isKeyExhausted(candidate)) {
                return { key: candidate, index: idx };
            }
        }
        return null; // All keys exhausted across ALL models!
    }

    parseRetryDelay(errorDetails, headers = {}) {
        if (!errorDetails && (!headers || Object.keys(headers).length === 0)) return 0;
        try {
            // 1. Check HTTP headers first (Retry-After, x-ratelimit-reset, retry-after-ms)
            const headerRetryAfter = headers?.['retry-after'] || headers?.['Retry-After'];
            if (headerRetryAfter) {
                const numSec = parseFloat(headerRetryAfter);
                if (!isNaN(numSec) && numSec > 0) {
                    return Math.round(numSec * 1000); // e.g. 120s -> 120,000ms
                }
                const dateParsed = Date.parse(headerRetryAfter);
                if (!isNaN(dateParsed)) {
                    const diffMs = dateParsed - Date.now();
                    if (diffMs > 0) return diffMs;
                }
            }

            const resetHeader = headers?.['x-ratelimit-reset'] || headers?.['x-ratelimit-reset-requests'];
            if (resetHeader) {
                const resetVal = parseFloat(resetHeader);
                if (!isNaN(resetVal)) {
                    const resetMs = resetVal > 1e11 ? resetVal : resetVal * 1000;
                    const diff = resetMs - Date.now();
                    if (diff > 0) return diff;
                }
            }

            const msHeader = headers?.['retry-after-ms'] || headers?.['x-retry-in'];
            if (msHeader) {
                const ms = parseFloat(msHeader);
                if (!isNaN(ms) && ms > 0) return Math.round(ms);
            }

            // 2. Check errorDetails object or string
            const text = typeof errorDetails === 'string' ? errorDetails : JSON.stringify(errorDetails);

            const metaDelayMatch = text.match(/retryDelay["']?\s*:\s*["']?(\d+(?:\.\d+)?)\s*s/i);
            if (metaDelayMatch) {
                return Math.round(parseFloat(metaDelayMatch[1]) * 1000);
            }

            const hourMatch = text.match(/(\d+)\s*h(?:our|ours)?/i);
            const minMatch = text.match(/(\d+)\s*m(?:in|inute|inutes)?(?![a-z])/i);
            const secMatch = text.match(/(\d+(?:\.\d+)?)\s*s(?:ec|econd|econds)?(?![a-z])/i);

            let parsedSeconds = 0;
            if (hourMatch) parsedSeconds += parseInt(hourMatch[1], 10) * 3600;
            if (minMatch) parsedSeconds += parseInt(minMatch[1], 10) * 60;
            if (secMatch) parsedSeconds += parseFloat(secMatch[1]);

            if (parsedSeconds > 0) {
                // DO NOT CLAMP TO 60s! Full provider wait time respected
                return Math.round(parsedSeconds * 1000);
            }

            return 0;
        } catch (e) {
            return 0;
        }
    }

    calculateBackoff(model, baseDelayMs = 20000) {
        const jitter = Math.floor(Math.random() * Math.min(baseDelayMs * 0.2, 4000));
        return baseDelayMs + jitter;
    }

    async acquireSlot(model, estimatedTokens, timeoutMs, options) {
        return this.acquireDispatchSlot(model, estimatedTokens, timeoutMs, options);
    }

    /**
     * Record quota / 429 error and update cooldowns with dynamic retryDelay parsing
     * Granular key-level tracking prevents one worker's 429 from halting other workers
     */
    recordQuotaError(model, statusCodeOrErr = 429, errorDetails = '', apiKey = '', headers = {}) {
        let statusCode = 429;
        let details = errorDetails;

        if (typeof statusCodeOrErr === 'number') {
            statusCode = statusCodeOrErr;
        } else if (statusCodeOrErr && typeof statusCodeOrErr === 'object') {
            details = statusCodeOrErr;
            statusCode = statusCodeOrErr.status || statusCodeOrErr.statusCode || 429;
            if (statusCodeOrErr.headers) headers = statusCodeOrErr.headers;
        }

        const now = Date.now();
        const errorType = this.classifyApiError(details, statusCode, headers);

        // True Per-Model Daily Quota Exhaustion detection (v8.1 Fix):
        // Google Free Tier enforces SEPARATE daily RPD buckets per model family (e.g. 20/day on 3.6-flash vs high RPD on 3.5-flash-lite).
        // Therefore, a daily limit on ONE model MUST ONLY cool down that specific (model, apiKey) pair — NEVER ban the entire key across healthy models!
        const detailsStr = typeof details === 'string' ? details : JSON.stringify(details || '');
        const isExplicitDailyLimit = /daily|per-day|per\s+day|PerDay|per_day|GenerateRequestsPerDay|RequestsPerDay|limit:\s*20\b/i.test(detailsStr);

        // v8.6 Fix: Separate transient RPM bursts ("Resource has been exhausted") from Daily RPD exhaustion!
        // Penalizing transient RPM bursts on high-RPD models like gemini-3.5-flash-lite with 60s froze all 9 keys at once
        // and unnecessarily forced fallback to weak gemini-3.1-flash-lite-preview! Use 12s for transient RPM unless header specifies longer.
        let cooldownDuration = statusCode === 503 ? 8000 : 12000;

        // Dynamic retryDelay parsing: No artificial clamping when provider specifies an explicit wait!
        if (details || headers) {
            try {
                const parsedMs = this.parseRetryDelay(details, headers);
                if (parsedMs > 0) {
                    cooldownDuration = parsedMs + Math.floor(Math.random() * 400); // Add slight jitter
                }
            } catch (e) {}
        }

        if (isExplicitDailyLimit && statusCode === 429) {
            // Preserve long per-model cooldown (parsed retryDelay or 60 min fallback, capped at 6h) without overwriting back to 12s
            const dailyCooldownMs = Math.min(Math.max(cooldownDuration, 3600000), 6 * 3600 * 1000);
            cooldownDuration = dailyCooldownMs;
            if (apiKey) {
                this.recordModelKeyCooldown(model, apiKey, dailyCooldownMs);
                const pool = this.registry.FALLBACK_POOL || [];
                const allModelsDeadForKey = pool.length > 0 && pool.every(m => !this.isModelAvailable(m, apiKey));
                if (allModelsDeadForKey) {
                    this.markKeyExhausted(apiKey, now + dailyCooldownMs);
                    console.warn(`🛑 [ModelRouter Daily Quota] Key (...${apiKey.slice(-6)}) cạn RPD trên TOÀN BỘ model pool -> tạm khóa ${Math.round(dailyCooldownMs / 60000)} phút.`);
                } else {
                    console.warn(`⏳ [ModelRouter Per-Model RPD] Model [${model}] trên Key (...${apiKey.slice(-6)}) cạn RPD ngày -> cooldown riêng model này ${Math.round(dailyCooldownMs / 60000)} phút (giữ nguyên key cho các model còn hạn mức).`);
                }
            } else {
                this.modelCooldowns.set(model, now + dailyCooldownMs);
            }
        }

        // Minimum 1000ms cooldown, respect exact provider delay even if 120s or more
        cooldownDuration = Math.max(cooldownDuration, 1000);

        if (statusCode === 429 || statusCode === 503) {
            if (statusCode === 503) {
                // HTTP 503 is a model-level provider overload/outage: apply short model-wide cooldown (8s)
                // so all keys immediately pivot to the next healthy model in FALLBACK_POOL instead of hammering a 503 model.
                const modelWide503Ms = Math.max(cooldownDuration, 8000);
                this.modelCooldowns.set(model, now + modelWide503Ms);
                if (apiKey) {
                    const keyId = apiKey.slice(-6);
                    this.modelCooldowns.set(`${model}:${keyId}`, now + modelWide503Ms);
                }
                console.warn(`⚠️ [ModelRouter 503 Fast-Pivot] Model [${model}] gặp HTTP 503 (overload). Tạm ẩn toàn cục ${Math.round(modelWide503Ms / 1000)}s để xoay tức thì sang model khỏe hơn.`);
            } else if (apiKey) {
                const keyId = apiKey.slice(-6);
                const existingUntil = this.modelCooldowns.get(`${model}:${keyId}`) || 0;
                const targetUntil = Math.max(existingUntil, now + cooldownDuration);
                this.modelCooldowns.set(`${model}:${keyId}`, targetUntil);
                if (!isExplicitDailyLimit) {
                    console.warn(`⚠️ [ModelRouter Quota Guard] Model [${model}] trên Key (...${keyId}) gặp lỗi ${statusCode}. Cooldown ${Math.round((targetUntil - now) / 1000)}s.`);
                }
            } else {
                const existingUntil = this.modelCooldowns.get(model) || 0;
                const targetUntil = Math.max(existingUntil, now + cooldownDuration);
                this.modelCooldowns.set(model, targetUntil);
                if (!isExplicitDailyLimit) {
                    console.warn(`⚠️ [ModelRouter Quota Guard] Model [${model}] gặp lỗi ${statusCode}. Dynamic cooldown ${Math.round((targetUntil - now) / 1000)}s.`);
                }
            }

            // Check if all models in FALLBACK_POOL are currently exhausted for this key
            const pool = this.registry.FALLBACK_POOL || [];
            const allExhausted = pool.every(m => !this.isModelAvailable(m, apiKey));

            if (allExhausted && statusCode === 429 && !apiKey) {
                this.globalCooldownUntil = now + Math.min(cooldownDuration, 120000);
                console.warn(`⚠️ [ModelRouter Circuit Breaker] Các model trong pool đang phục hồi nhịp độ quota...`);
            }
        }
    }

    /**
     * Get real-time budget and quota status
     */
    getBudgetStatus() {
        this.cleanSlidingWindows();
        const currentRPM = this.requestTimestamps.length;
        const currentTPM = this.tokenUsage.reduce((sum, item) => sum + (item.tokens || 0), 0);
        const currentRPD = this.dailyRequests.length;

        return {
            rpm: {
                current: currentRPM,
                limit: this.limits.maxRPM,
                percent: Math.min(100, Math.round((currentRPM / this.limits.maxRPM) * 100))
            },
            tpm: {
                current: currentTPM,
                limit: this.limits.maxTPM,
                percent: Math.min(100, Math.round((currentTPM / this.limits.maxTPM) * 100))
            },
            rpd: {
                current: currentRPD,
                limit: this.limits.maxRPD,
                percent: Math.min(100, Math.round((currentRPD / this.limits.maxRPD) * 100))
            },
            scheduler: {
                inflightRequests: this.inflightRequests,
                maxInflight: this.maxInflight,
                queueLength: this.dispatchQueue.length
            },
            circuitBreaker: {
                tripped: this.isCircuitBreakerTripped(),
                remainingMs: Math.max(0, this.globalCooldownUntil - Date.now()),
                cooldownModels: Array.from(this.modelCooldowns.entries())
                    .filter(([_, until]) => Date.now() < until)
                    .map(([model, until]) => ({ model, remainingSeconds: Math.ceil((until - Date.now()) / 1000) }))
            }
        };
    }

    /**
     * Check whether at least one key in `poolKeys` is available (not exhausted & not in per-(model,key) cooldown) for `model`.
     */
    isModelAvailableInPool(model, poolKeys = []) {
        if (!model) return false;
        if (!this.isModelAvailable(model)) return false;
        if (!Array.isArray(poolKeys) || poolKeys.length === 0) return true;
        return poolKeys.some(k => k && !this.isKeyExhausted(k) && this.isModelAvailable(model, k));
    }

    /**
     * Resolve the optimal model based on agent role and task mode.
     * v8.5 Fix: Accepts optional `apiKey` and `poolKeys` so per-(model, key) daily RPD cooldowns are respected
     * BEFORE dispatching — eliminating 700+ wasted 429 collisions on exhausted SMART models!
     */
    resolveModel(role = 'developer', mode = 'standard', apiKey = '', poolKeys = null) {
        let chosenTier = 'STANDARD';

        if (mode === 'fast' || mode === 'compaction' || role === 'summarizer' || role === 'filter') {
            chosenTier = 'FAST';
        } else if (mode === 'deep_research' || mode === 'autonomous') {
            chosenTier = 'STANDARD';
        } else {
            // standard mode: director, coordinator, developer, critic, synthesis all use SMART_MODEL
            chosenTier = 'STANDARD';
        }

        let model = this.registry[chosenTier] || this.defaultModel;

        // Check availability respecting both model-wide AND per-(model, apiKey) / pool cooldowns
        const hasPool = Array.isArray(poolKeys) && poolKeys.length > 0;
        const modelHealthy = hasPool
            ? this.isModelAvailableInPool(model, poolKeys)
            : this.isModelAvailable(model, apiKey);

        if (!modelHealthy) {
            let fallback = null;
            if (hasPool) {
                const pool = this.registry.FALLBACK_POOL || [];
                fallback = pool.find(m => m !== model && this.isModelAvailableInPool(m, poolKeys)) || null;
            }
            if (!fallback) {
                fallback = this.getFallbackModel(model, 1, apiKey);
            }
            if (fallback) {
                console.warn(`🔄 [ModelRouter] Model [${model}] đang trong cooldown 429/RPD, tự động định tuyến sang [${fallback}]`);
                model = fallback;
            }
        }

        this.logDispatch(role, mode, chosenTier, model);
        return model;
    }

    /**
     * Get fallback model on retry with Quota & Pool-Level Cooldown awareness.
     * v8.6 Fix: Accepts optional `poolKeys` so retries (`attempt > 1`) check whether ANY key in `poolKeys`
     * is viable for each candidate model — eliminating the deadly ping-pong back into RPD-dead SMART models!
     */
    getFallbackModel(currentModel, attempt = 1, apiKey = '', poolKeys = null) {
        this.cleanSlidingWindows();

        const pool = this.registry.FALLBACK_POOL || [];
        if (pool.length === 0) return this.defaultModel || 'gemini-3.5-flash-lite';

        const hasPool = Array.isArray(poolKeys) && poolKeys.length > 0;
        const isCandidateViable = (m) => hasPool
            ? this.isModelAvailableInPool(m, poolKeys)
            : this.isModelAvailable(m, apiKey);

        // v8.4/v8.6 Priority-Ordered Fallback: FALLBACK_POOL is ordered strongest -> weakest.
        // Pick the STRONGEST model viable on the key/pool, NEVER bouncing back to a model dead across the entire pool!
        const viable = pool.filter(m => m !== currentModel && isCandidateViable(m));

        if (viable.length > 0) {
            const nextModel = viable[0];
            console.log(`🔄 [ModelRouter] Fallback mạnh nhất khả dụng (attempt ${attempt}): [${currentModel}] -> [${nextModel}]`);
            return nextModel;
        }

        // Check if currentModel itself is still viable on another key in the pool before declaring exhaustion
        const anyViable = pool.filter(isCandidateViable);
        if (anyViable.length > 0) {
            return anyViable[0];
        }

        // Circuit Breaker: Nếu toàn bộ Fallback Pool đều dính 429, ngắt mạch hoàn toàn và trả về null để dừng spam
        if (this.isCircuitBreakerTripped()) {
            return null;
        }

        // Pick whichever model's shortest per-key/model cooldown expires soonest (preferring -lite over daily-exhausted 3.5/3.6 when tied)
        let earliestModel = pool[0];
        let minCooldown = Infinity;
        for (const m of pool) {
            let cd = this.modelCooldowns.get(m) || 0;
            if (hasPool) {
                const keyCds = poolKeys.map(k => this.modelCooldowns.get(`${m}:${String(k).slice(-6)}`) || 0);
                cd = Math.max(cd, Math.min(...keyCds));
            } else if (apiKey) {
                cd = Math.max(cd, this.modelCooldowns.get(`${m}:${apiKey.slice(-6)}`) || 0);
            }
            if (cd < minCooldown) {
                minCooldown = cd;
                earliestModel = m;
            }
        }
        return earliestModel || this.defaultModel || 'gemini-3.5-flash-lite';
    }

    /**
     * Compute shortest remaining cooldown (ms) across non-daily cooled models in `poolKeys` so callers pause ONCE
     * for RPM window refill instead of hammering cooled keys every 400ms.
     */
    getPoolCooldownWaitMs(poolKeys = [], candidateModels = null) {
        this.cleanSlidingWindows();
        const now = Date.now();
        const pool = Array.isArray(candidateModels) && candidateModels.length > 0
            ? candidateModels
            : (this.registry.FALLBACK_POOL || []);
        const hasPool = Array.isArray(poolKeys) && poolKeys.length > 0;
        let minRemaining = Infinity;
        for (const m of pool) {
            if (hasPool ? this.isModelAvailableInPool(m, poolKeys) : this.isModelAvailable(m)) {
                return 0;
            }
            const modelCd = this.modelCooldowns.get(m) || 0;
            if (hasPool) {
                for (const k of poolKeys) {
                    if (!k || this.isKeyExhausted(k)) continue;
                    const until = Math.max(modelCd, this.modelCooldowns.get(`${m}:${String(k).slice(-6)}`) || 0);
                    const rem = until - now;
                    // Ignore multi-hour daily RPD bans; target transient RPM/503 windows (<= 90s)
                    if (rem > 0 && rem <= 90000 && rem < minRemaining) {
                        minRemaining = rem;
                    }
                }
            } else {
                const rem = modelCd - now;
                if (rem > 0 && rem <= 90000 && rem < minRemaining) {
                    minRemaining = rem;
                }
            }
        }
        return minRemaining === Infinity ? 10000 : Math.min(Math.max(minRemaining + 300, 2000), 15000);
    }

    logDispatch(role, mode, tier, model) {
        this.dispatchLog.push({
            timestamp: new Date().toISOString(),
            role,
            mode,
            tier,
            model
        });
        if (this.dispatchLog.length > 200) this.dispatchLog.shift();
    }

    getStats() {
        return {
            totalDispatches: this.dispatchLog.length,
            recentDispatches: this.dispatchLog.slice(-10),
            registry: this.registry,
            budget: this.getBudgetStatus()
        };
    }
}

module.exports = { ModelRouter };
