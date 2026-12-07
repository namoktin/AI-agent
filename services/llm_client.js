/**
 * services/llm_client.js
 * Centralized Hybrid LLM Client (SMART_FALLBACKS 3.6/3.5-flash/3-flash-preview -> FAST_MODELS 3.5/3.1-flash-lite)
 * Full worker-isolated key pool scanning with granular per-(model, key) cooldown tracking & fast 503 pivot.
 */

const SMART_MODEL = process.env.GEMINI_SMART_MODEL || 'gemini-3.6-flash';
const SMART_FALLBACKS = Array.from(new Set([
    SMART_MODEL,
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3-flash-preview'
]));
const FAST_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest'];

function buildBodyForModel(requestBody, modelName, thinkingLevel = 'MEDIUM') {
    const cloned = {
        ...requestBody,
        generationConfig: { ...(requestBody?.generationConfig || {}) }
    };
    const supportsThinking = /^gemini-3(?:\.\d+)?-flash(?:-lite)?(?:-preview)?$/i.test(modelName);
    if (supportsThinking) {
        if (!cloned.generationConfig.thinkingConfig) {
            cloned.generationConfig.thinkingConfig = { thinkingLevel };
        }
        // v7.6: Never force greedy topK=1 / topP=0.1 / temp=0.0 on Gemini 3 Thinking models (prevents empty len=0 loops)
        delete cloned.generationConfig.topK;
        delete cloned.generationConfig.topP;
        cloned.generationConfig.temperature = 1.0;
        if ((cloned.generationConfig.maxOutputTokens || 0) < 16384) {
            cloned.generationConfig.maxOutputTokens = 16384;
        }
    } else if (cloned.generationConfig.thinkingConfig) {
        delete cloned.generationConfig.thinkingConfig;
    }
    return cloned;
}

function getApiKeyPool(orchestrator = null) {
    if (orchestrator) {
        const store = orchestrator.asyncLocalStorage?.getStore();
        if (store && Array.isArray(store.apiKeys) && store.apiKeys.length > 0) {
            return store.apiKeys;
        }
        if (Array.isArray(orchestrator.apiKeys) && orchestrator.apiKeys.length > 0) {
            return orchestrator.apiKeys;
        }
    }
    const raw = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
    return raw.split(',').map(k => k.trim()).filter(Boolean);
}

/**
 * Pick the first key in the pool that still has quota available for targetModel.
 */
function pickAvailableKeyForModel(modelRouter, keys, targetModel, startIdx = 0) {
    if (!Array.isArray(keys) || keys.length === 0) return null;
    for (let offset = 0; offset < keys.length; offset++) {
        const idx = (startIdx + offset) % keys.length;
        const key = keys[idx];
        if (!modelRouter || typeof modelRouter.isModelAvailable !== 'function' || modelRouter.isModelAvailable(targetModel, key)) {
            return { key, index: idx };
        }
    }
    return null;
}

/**
 * Call Gemini Vision / GenerateContent with 2-tier Hybrid Routing:
 * Pass 1: SMART_MODEL (gemini-3.5-flash) across all available keys (fail-fast, cooldown-aware)
 * Pass 2: FAST_MODEL (gemini-3.1-flash-lite -> gemini-flash-lite-latest) across all keys
 */
async function callGeminiHybrid({
    requestBody,
    orchestrator = null,
    smartTimeoutMs = 15000,
    fastTimeoutMs = 20000,
    maxDurationMs = 55000,
    preferredModel = '',
    strictPinned = false,
    allowSmart = true,
    thinkingLevel = 'MEDIUM',
    tag = 'HybridLLM'
}) {
    const keys = getApiKeyPool(orchestrator);
    const mr = orchestrator?.modelRouter || null;
    const startIdx = orchestrator?.currentKeyIndex || 0;
    const deadline = Date.now() + Math.max(8000, Number(maxDurationMs) || 55000);

    let geminiRes = null;
    let lastErr = '';
    let successModel = '';
    let usedKeyIndex = startIdx;

    if (strictPinned && preferredModel) {
        const pinnedPayload = buildBodyForModel(requestBody, preferredModel, thinkingLevel);
        for (let offset = 0; offset < Math.max(1, keys.length); offset++) {
            const remMs = deadline - Date.now();
            if (remMs <= 1500) break;
            const keyIdx = (startIdx + offset) % Math.max(1, keys.length);
            const currentKey = keys.length > 0 ? keys[keyIdx] : '';
            if (mr && currentKey && typeof mr.isModelAvailable === 'function' && !mr.isModelAvailable(preferredModel, currentKey)) {
                continue;
            }
            const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${preferredModel}:generateContent?key=${currentKey}`;
            try {
                geminiRes = await fetch(apiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(pinnedPayload),
                    signal: AbortSignal.timeout(Math.max(3000, Math.min(fastTimeoutMs, remMs)))
                });
                if (geminiRes && geminiRes.ok) {
                    successModel = preferredModel;
                    usedKeyIndex = keyIdx;
                    console.log(`📌 [${tag}] StrictPin [${preferredModel}] thành công trên Key #${keyIdx + 1}`);
                    break;
                }
                if (geminiRes && (geminiRes.status === 503 || geminiRes.status === 429)) {
                    lastErr = `PINNED [${preferredModel}] Key ${keyIdx + 1} HTTP ${geminiRes.status}`;
                    continue;
                } else if (geminiRes) {
                    lastErr = await geminiRes.text();
                }
            } catch (e) {
                lastErr = e.message;
            }
        }
    } else {
        // PASS 1: SMART_FALLBACKS (3.6-flash -> 3.5-flash -> 3-flash-preview, fail-fast on 1st timeout or 503, leaving budget >= 15s for FAST_MODELS)
        const preferFastDirectly = FAST_MODELS.includes(preferredModel);
        if (allowSmart && !preferFastDirectly) {
            smart_model_loop: for (const smartModel of SMART_FALLBACKS) {
                if ((deadline - Date.now()) < 16000) break;
                if (mr && typeof mr.isModelAvailable === 'function' && !mr.isModelAvailable(smartModel)) {
                    continue;
                }
                let smartTimeouts = 0;
                const smartPayload = buildBodyForModel(requestBody, smartModel, thinkingLevel);
                for (let offset = 0; offset < Math.max(1, keys.length); offset++) {
                    const remMs = deadline - Date.now();
                    if (remMs < 15000) break smart_model_loop;
                    const keyIdx = (startIdx + offset) % Math.max(1, keys.length);
                    const currentKey = keys.length > 0 ? keys[keyIdx] : '';
                    if (mr && currentKey && typeof mr.isModelAvailable === 'function' && !mr.isModelAvailable(smartModel, currentKey)) {
                        continue;
                    }
                    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${smartModel}:generateContent?key=${currentKey}`;
                    try {
                        geminiRes = await fetch(apiUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(smartPayload),
                            signal: AbortSignal.timeout(Math.max(4000, Math.min(smartTimeoutMs, remMs - 10000)))
                        });
                        if (geminiRes && geminiRes.ok) {
                            successModel = smartModel;
                            usedKeyIndex = keyIdx;
                            console.log(`🎯 [${tag}] SMART_MODEL [${smartModel}] thành công trên Key #${keyIdx + 1}`);
                            break smart_model_loop;
                        }
                        if (geminiRes && geminiRes.status === 503) {
                            if (mr && typeof mr.recordQuotaError === 'function') {
                                mr.recordQuotaError(smartModel, 503, 'Model overloaded', currentKey);
                            }
                            lastErr = `SMART [${smartModel}] HTTP 503`;
                            break; // Model-level 503 -> immediately pivot to next smart model!
                        }
                        if (geminiRes && geminiRes.status === 429) {
                            let errBody = '';
                            try { errBody = await geminiRes.text(); } catch (e) {}
                            const isDaily = /daily|per-day|per\s+day|PerDay|per_day|GenerateRequestsPerDay|RequestsPerDay|limit:\s*20\b/i.test(errBody);
                            if (mr && typeof mr.recordModelKeyCooldown === 'function' && currentKey) {
                                mr.recordModelKeyCooldown(smartModel, currentKey, isDaily ? 3600000 : 55000);
                            }
                            lastErr = `SMART [${smartModel}] Key ${keyIdx + 1} HTTP 429`;
                            continue;
                        } else if (geminiRes) {
                            lastErr = await geminiRes.text();
                        }
                    } catch (e) {
                        smartTimeouts++;
                        if (mr && typeof mr.recordModelKeyCooldown === 'function' && currentKey) {
                            mr.recordModelKeyCooldown(smartModel, currentKey, 180000);
                        }
                        lastErr = e.message;
                        if (smartTimeouts >= 1) break;
                    }
                }
            }
        }

        // PASS 2: FAST_MODEL fallback across pool (pivoting immediately on 503)
        if (!geminiRes || !geminiRes.ok) {
            fast_loop: for (const model of FAST_MODELS) {
                if ((deadline - Date.now()) < 2000) break;
                if (mr && typeof mr.isModelAvailable === 'function' && !mr.isModelAvailable(model)) {
                    continue;
                }
                const fastPayload = buildBodyForModel(requestBody, model, thinkingLevel);
                for (let offset = 0; offset < Math.max(1, keys.length); offset++) {
                    const remMs = deadline - Date.now();
                    if (remMs < 2000) break fast_loop;
                    const keyIdx = (startIdx + offset) % Math.max(1, keys.length);
                    const currentKey = keys.length > 0 ? keys[keyIdx] : '';
                    if (mr && currentKey && typeof mr.isModelAvailable === 'function' && !mr.isModelAvailable(model, currentKey)) {
                        continue;
                    }
                    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${currentKey}`;
                    try {
                        geminiRes = await fetch(apiUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(fastPayload),
                            signal: AbortSignal.timeout(Math.max(3000, Math.min(fastTimeoutMs, remMs)))
                        });
                        if (geminiRes && geminiRes.ok) {
                            successModel = model;
                            usedKeyIndex = keyIdx;
                            console.log(`⚡ [${tag}] FAST_MODEL [${model}] thành công trên Key #${keyIdx + 1}`);
                            break fast_loop;
                        }
                        if (geminiRes && geminiRes.status === 503) {
                            if (mr && typeof mr.recordQuotaError === 'function') {
                                mr.recordQuotaError(model, 503, 'Model overloaded', currentKey);
                            }
                            lastErr = `FAST [${model}] HTTP 503`;
                            break; // Pivot to next fast model immediately
                        }
                        if (geminiRes && geminiRes.status === 429) {
                            lastErr = `FAST [${model}] Key ${keyIdx + 1} HTTP 429`;
                            continue;
                        } else if (geminiRes) {
                            lastErr = await geminiRes.text();
                        }
                    } catch (e) {
                        lastErr = e.message;
                    }
                }
            }
        }
    }

    if (!geminiRes || !geminiRes.ok) {
        return { ok: false, error: lastErr || 'All models/keys exhausted', model: '', keyIndex: usedKeyIndex, data: null };
    }

    const data = await geminiRes.json();
    const text = data.candidates?.[0]?.content?.parts?.filter(p => p.text && !p.thought).map(p => p.text).join('\n')
        || data.candidates?.[0]?.content?.parts?.filter(p => p.text).map(p => p.text).join('\n')
        || '';
    return { ok: true, model: successModel, keyIndex: usedKeyIndex, data, text };
}

module.exports = {
    SMART_MODEL,
    SMART_FALLBACKS,
    FAST_MODELS,
    getApiKeyPool,
    pickAvailableKeyForModel,
    callGeminiHybrid
};
