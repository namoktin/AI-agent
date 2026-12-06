/**
 * core/orchestrator/FinalSynthesis.js
 * Clean Final Synthesis & Format Verification Engine
 * Uses full-pool Hybrid Routing (SMART_MODEL gemini-3.5-flash -> FAST_MODEL gemini-3.1-flash-lite)
 * with zero GAIA hardcoding and 4 abstract core synthesis principles.
 */

const { SMART_MODEL, SMART_FALLBACKS, FAST_MODELS } = require('../../services/llm_client');

/**
 * General formatting sanitizer: strips stray markdown code fences (```json, ```)
 * around/after FINAL ANSWER: so extractors never capture 'json' or fence syntax.
 */
function sanitizeFinalAnswerFormatting(rawText) {
    if (!rawText || typeof rawText !== 'string') return '';
    let text = rawText.trim();

    // v8.1 Anti-Leak Guard: Strip accidental raw [TOOL RESULT: ...] / [TOOL FILE: ...] envelopes if a model echoed them
    if (/\[TOOL (?:RESULT|FILE):/i.test(text)) {
        const finalAnsIdx = text.search(/FINAL ANSWER:/i);
        if (finalAnsIdx !== -1) {
            text = text.slice(finalAnsIdx).trim();
        } else {
            text = text.replace(/\[TOOL (?:RESULT|FILE):[^\]]*\][\s\S]*?(?=\n\n(?![\[{])|$)/gi, '').trim();
        }
    }

    // Unwrap if the entire output is wrapped in a single markdown code fence
    const fullFence = text.match(/^```(?:json|text|markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
    if (fullFence) {
        text = fullFence[1].trim();
    }

    // Handle "FINAL ANSWER:\n```json\n...\n```" or "FINAL ANSWER: ```json ..."
    text = text.replace(
        /FINAL ANSWER:\s*```(?:json|text|markdown|md)?\s*\r?\n?([\s\S]*?)\r?\n?```/gi,
        (_, inner) => {
            let cleaned = String(inner || '').trim();
            try {
                const parsed = JSON.parse(cleaned);
                if (parsed && typeof parsed === 'object') {
                    const val = parsed.final_answer ?? parsed.answer ?? parsed.result ?? parsed.value;
                    if (val !== undefined && val !== null) {
                        cleaned = Array.isArray(val) ? val.join(', ') : String(val);
                    }
                }
            } catch (e) {}
            return `FINAL ANSWER: ${cleaned.replace(/\r?\n/g, ' ').trim()}`;
        }
    );

    // Strip any dangling lone fence token right after FINAL ANSWER: (e.g. "FINAL ANSWER: ```json")
    text = text.replace(/FINAL ANSWER:\s*`{1,3}(?:json|text|markdown|md)?\s*$/gim, 'FINAL ANSWER:');

    // Remove inline backticks wrapping the entire answer on the FINAL ANSWER line
    text = text.replace(/(FINAL ANSWER:\s*)`([^`\r\n]+)`(\s*)$/gim, '$1$2$3');

    return text.trim();
}

function buildSynthesisPrompt(targetQuestion, isBenchmarkOrFactual) {
    if (isBenchmarkOrFactual) {
        return `TARGET QUESTION:
"""
${targetQuestion}
"""

FINAL SYNTHESIS & CONSTRAINT AUDIT (MANDATORY BEFORE ANSWERING):
1. EXPLICIT FORMAT, UNIT SCALE & CONSTRAINT COMPLIANCE: Re-read EVERY formatting rule in the target question:
   - Unit scale / magnitude & precision: If the question asks "how many thousand / million / billion / hundred [units]" (e.g., "how many thousand hours"), divide the raw quantity by 1,000 / 1,000,000 / 1,000,000,000 / 100 so the number matches the requested scale. If the question asks to report a value "in [Unit A], rounded to the nearest [Unit B]" (e.g., "in Angstroms, rounded to the nearest picometer" or "in meters, rounded to the nearest centimeter"), keep the numeric value in Unit A rounded to the decimal precision corresponding to Unit B — do NOT convert the number into Unit B.
   - Abbreviation ban: If the question asks for an answer "without abbreviations", "no abbreviations", or "full name", expand EVERY abbreviation (e.g., "St." -> "Saint", "Mt." -> "Mount", "Dr." -> "Doctor").
   - Forbidden prefix/unit/symbol: Strip any prefix, unit, currency symbol, or word the question explicitly tells you to omit.
   - Yes/No, Multi-Part & Entity Completeness: For pure Yes/No questions answer exactly 'Yes' or 'No'; however, for conditional or multi-part questions (e.g. "If inaccurate, what word should replace...", or "Compute X and pick winner"), verify ALL sub-parts and include EVERY requested numeric score AND label/winner together (never drop the computed numbers when naming the winner). When asked for a person's name without restricting to first or last name only, output their full name (e.g., First Last). Match requested units, rounding, list ordering, and delimiters strictly.
2. EMPIRICAL & COMPUTATIONAL FIDELITY (NO RE-REASONING): Trust verified values produced by executed tools (Python RUN_CODE stdout, spreadsheet/document inspection, primary web pages). Never override a verified Python calculation with memory, and never trust placeholder/dummy print statements without real computation.
3. NATURAL WORD SEGMENTATION & FULL SPECIFICITY: Preserve exact defining modifiers/titles from primary evidence. When outputting an extracted sentence or decoded string from a grid/cipher, ensure proper English word spacing, capitalization, and ending punctuation.
4. CLEAN FINAL LINE: NEVER wrap the FINAL ANSWER line itself in markdown code fences (\`\`\`json or \`\`\`), NEVER output bare \`def ...\` or \`function ...\` after \`FINAL ANSWER:\`, and add ZERO prose after the final line. (If the question explicitly asks to write, debug, or output code/functions, include BOTH the complete tested code block AND all exact RUN_CODE test outputs in the body ABOVE the final line.) End strictly with:
FINAL ANSWER: [YOUR ANSWER]`;
    }
    return `YÊU CẦU CỦA NGƯỜI DÙNG:
"""
${targetQuestion}
"""

Dựa trên toàn bộ kết quả tra cứu và công cụ đã thực thi ở trên, hãy tổng hợp và trình bày bản báo cáo/giải pháp kỹ thuật hoàn chỉnh, chi tiết từ đầu đến cuối theo chuẩn Markdown (bao gồm đầy đủ các đề mục ###, bảng số liệu định lượng, phân tích kỹ thuật, và toàn bộ mã nguồn script/pipeline nếu có) để bàn giao trực tiếp cho người dùng.`;
}

/**
 * Run independent FINAL_SYNTHESIS turn with flattened tool evidence and Hybrid SMART/FAST routing.
 */
async function runFinalSynthesis(orchestrator, {
    payload,
    requestBody,
    conversationContents,
    currentText,
    modelName,
    externalSignal,
    isUsingCustomAi,
    isBenchmarkOrFactual,
    toolIterationCount
}) {
    let finSlot = null;
    let finModel = 'gemini-3.5-flash';
    let text = currentText || '';

    try {
        const store = orchestrator.asyncLocalStorage.getStore();
        const allKeys = (store?.apiKeys && store.apiKeys.length > 0) ? store.apiKeys : (orchestrator.apiKeys || []);
        const isStrictPinned = Boolean(payload?.context?.strictPinnedModel && (payload?.context?.model || modelName));
        const strictPinnedTarget = isStrictPinned ? (payload?.context?.model || modelName) : null;
        const smartPool = isStrictPinned
            ? []
            : (Array.isArray(SMART_FALLBACKS) && SMART_FALLBACKS.length > 0 ? SMART_FALLBACKS : [SMART_MODEL]);

        const pickSmartKeyForModel = (targetModel) => {
            if (!orchestrator.modelRouter || allKeys.length === 0) return null;
            if (!orchestrator.modelRouter.isModelAvailable(targetModel)) return null;
            const startKIdx = store?.currentKeyIndex ?? orchestrator.currentKeyIndex ?? 0;
            for (let offset = 0; offset < allKeys.length; offset++) {
                const kIdx = (startKIdx + offset) % allKeys.length;
                const k = allKeys[kIdx];
                if (orchestrator.modelRouter.isModelAvailable(targetModel, k)) {
                    return { key: k, index: kIdx, model: targetModel };
                }
            }
            return null;
        };

        let smartKeyObj = null;
        for (const sm of smartPool) {
            smartKeyObj = pickSmartKeyForModel(sm);
            if (smartKeyObj) break;
        }
        if (isStrictPinned) {
            finModel = strictPinnedTarget;
            orchestrator.log(`📌 [FinalSynthesis StrictPin] Cố định model [${finModel}] cho FINAL_SYNTHESIS`);
        } else if (smartKeyObj) {
            finModel = smartKeyObj.model;
            if (store) store.currentKeyIndex = smartKeyObj.index;
            orchestrator.currentKeyIndex = smartKeyObj.index;
            orchestrator.log(`🎯 [Hybrid Routing] Chọn SMART_MODEL [${finModel}] trên Key #${smartKeyObj.index + 1} cho bước FINAL_SYNTHESIS`);
        } else {
            finModel = orchestrator.modelRouter ? orchestrator.modelRouter.resolveModel('developer', 'fast') : (modelName || 'gemini-3.5-flash-lite');
            orchestrator.log(`⚡ [Hybrid Routing] Pool SMART_MODEL đang hồi cooldown. Điều phối FAST_MODEL [${finModel}] cho FINAL_SYNTHESIS`);
        }

        if (orchestrator.modelRouter && typeof orchestrator.modelRouter.acquireDispatchSlot === 'function') {
            finSlot = await orchestrator.modelRouter.acquireDispatchSlot({
                estimatedTokens: 1500,
                model: finModel,
                priority: 1,
                maxDuration: orchestrator?.config?.timeout || 600000
            });
        }

        if (finSlot && !finSlot.granted) {
            orchestrator.log(`🛑 [QuotaScheduler] Finalize tổng kết công cụ hoãn do hết quota. Chuyển trạng thái QUOTA_WAITING.`);
            return {
                quotaDeferred: true,
                result: {
                    success: false,
                    status: 'QUOTA_WAITING',
                    retryable: true,
                    quotaDeferred: true,
                    conversationContents,
                    toolIterations: toolIterationCount,
                    error: 'Đang chờ ngân sách API để tổng kết báo cáo công cụ',
                    message: 'Đang chờ ngân sách API để hoàn tất báo cáo nghiệm thu'
                }
            };
        }

        const targetQuestion = (typeof payload === 'string' ? payload : (payload.userRequest || payload.task || '')).slice(0, 2000);
        const summaryPromptText = buildSynthesisPrompt(targetQuestion, isBenchmarkOrFactual);
        const rawEvidenceText = orchestrator._extractAllToolEvidence(conversationContents);
        const evidenceText = rawEvidenceText.length > 26000 ? rawEvidenceText.slice(-26000) : rawEvidenceText;
        const initialMediaParts = Array.isArray(conversationContents?.[0]?.parts)
            ? conversationContents[0].parts.filter(p => p && p.inlineData)
            : [];
        const finalContents = [
            {
                role: 'user',
                parts: [
                    ...initialMediaParts,
                    {
                        text: evidenceText
                            ? `DỮ LIỆU THỰC CHỨNG THU THẬP TỪ CÔNG CỤ (EVIDENCE COLLECTED):\n${evidenceText}\n\n${summaryPromptText}`
                            : summaryPromptText
                    }
                ]
            }
        ];

        // v8.5 CRITICAL FIX (eliminates 86x MALFORMED_FUNCTION_CALL / len=0 on Gemini 3 SMART models!):
        // FinalSynthesis strips `tools`, so it MUST NEVER inherit the developer agent's tool-forcing systemInstruction
        // (which commands "MUST call WEB_SEARCH / READ_URL / RUN_CODE" and causes Gemini 3.x to emit malformed tool calls).
        const synthesisSystemPrompt = isBenchmarkOrFactual
            ? 'You are a precision Final Synthesis & Verification specialist. All tool calls have already completed and their outputs are provided above. NEVER attempt to invoke any tool or function call. Synthesize the exact, concise, verified answer strictly from the collected evidence and format constraints, ending with: FINAL ANSWER: [YOUR ANSWER]'
            : 'You are a Final Synthesis technical writer. All tool calls have already completed and their outputs are provided above. NEVER attempt to invoke any tool or function call. Produce the complete, well-structured final deliverable directly from the collected evidence.';

        const finalizeBody = {
            contents: finalContents,
            systemInstruction: { parts: [{ text: synthesisSystemPrompt }] },
            // v8.0: Gemini 3 Thinking-safe crisp config (temperature 0.3, no topK/topP greedy lock, 32k output budget -> zero len=0 & zero temp=1.0 drift)
            generationConfig: { temperature: 0.3, maxOutputTokens: 32768 }
        };

        let finRes = null;
        let extractedFinText = '';

        const extractCandidateText = (finData) => {
            const finCandidate = finData?.candidates?.[0];
            if (!finCandidate || !finCandidate.content) return '';
            const textParts = finCandidate.content.parts?.filter(p => p.text && !p.thought).map(p => p.text) || [];
            const allParts = finCandidate.content.parts?.filter(p => p.text).map(p => p.text) || [];
            const thoughtParts = finCandidate.content.parts?.filter(p => p.thought).map(p => p.thought) || [];
            return sanitizeFinalAnswerFormatting(
                (textParts.length > 0 ? textParts : (allParts.length > 0 ? allParts : thoughtParts)).join('\n').trim()
            );
        };

        // TẦNG 1: Thử SMART_FALLBACKS (gemini-3.6-flash -> gemini-3.5-flash -> gemini-3-flash-preview, MEDIUM thinking + 45s timeout, fail-fast on 503)
        if (!isStrictPinned && smartPool.includes(finModel)) {
            const smartFinalizeBody = {
                ...finalizeBody,
                generationConfig: {
                    ...finalizeBody.generationConfig,
                    thinkingConfig: { thinkingLevel: 'MEDIUM' }
                }
            };
            tier1_loop: for (const candidateSmart of smartPool) {
                let smartTimeouts = 0;
                let keyObj = (smartKeyObj && smartKeyObj.model === candidateSmart) ? smartKeyObj : pickSmartKeyForModel(candidateSmart);
                while (keyObj) {
                    if (store) store.currentKeyIndex = keyObj.index;
                    orchestrator.currentKeyIndex = keyObj.index;
                    finModel = candidateSmart;
                    try {
                        finRes = await orchestrator._callModelApi({
                            modelName: candidateSmart,
                            requestBody: smartFinalizeBody,
                            externalSignal,
                            timeoutMs: 45000,
                            useCustomAi: isUsingCustomAi,
                            maxApiRetries: 0
                        });
                        if (finRes && finRes.ok) {
                            const finData = await finRes.json();
                            const finTokenMetrics = orchestrator._extractTokensFromResponseData(finData, smartFinalizeBody, text);
                            orchestrator._recordTokenUsage(finTokenMetrics);
                            extractedFinText = extractCandidateText(finData);
                            const fr = finData?.candidates?.[0]?.finishReason || 'UNKNOWN';
                            const thTok = finData?.usageMetadata?.thoughtsTokenCount || 0;
                            orchestrator.log(`🔍 [Finalize] status=200, ok=true, model=${candidateSmart} (Key #${keyObj.index + 1}, len=${extractedFinText.length}, finish=${fr}, thinkTok=${thTok})`);
                            if (extractedFinText && (!isBenchmarkOrFactual || /FINAL ANSWER:\s*\S+/i.test(extractedFinText))) {
                                break tier1_loop;
                            }
                            orchestrator.log(`⚠️ [Finalize] [${candidateSmart}] trả text rỗng/thiếu FINAL ANSWER (len=${extractedFinText.length}, finish=${fr}). Chuyển model tiếp theo để chốt.`);
                            finRes = null;
                            break;
                        }
                        if (finRes && finRes.status === 503) {
                            if (orchestrator.modelRouter?.recordQuotaError) {
                                orchestrator.modelRouter.recordQuotaError(candidateSmart, 503, 'Model overloaded', keyObj.key);
                            }
                            orchestrator.log(`⚠️ [Hybrid Routing] [${candidateSmart}] HTTP 503 -> xoay tức thì sang model SMART kế tiếp.`);
                            break; // Model-level 503 -> pivot to next smart model immediately!
                        }
                        let errTxt = '';
                        try { errTxt = await finRes.clone().text(); } catch (e) {}
                        const isTrueDaily = /daily|per-day|per\s+day|PerDay|per_day|GenerateRequestsPerDay|RequestsPerDay|limit:\s*20\b/i.test(errTxt);
                        if (orchestrator.modelRouter?.recordModelKeyCooldown) {
                            orchestrator.modelRouter.recordModelKeyCooldown(candidateSmart, keyObj.key, isTrueDaily ? 3600000 : 55000);
                        }
                        orchestrator.log(`⚠️ [Hybrid Routing] [${candidateSmart}] Key #${keyObj.index + 1} HTTP ${finRes?.status} (${isTrueDaily ? 'Daily RPD -> 60m cooldown' : 'RPM -> 55s cooldown'}). Quét key tiếp theo...`);
                    } catch (sErr) {
                        smartTimeouts++;
                        if (orchestrator.modelRouter?.recordModelKeyCooldown) {
                            orchestrator.modelRouter.recordModelKeyCooldown(candidateSmart, keyObj.key, 90000);
                        }
                        orchestrator.log(`⚠️ [Hybrid Routing] [${candidateSmart}] Key #${keyObj.index + 1} timeout/err (${sErr.message}).`);
                        if (smartTimeouts >= 1) break;
                    }
                    keyObj = pickSmartKeyForModel(candidateSmart);
                }
            }
            if (!extractedFinText || (isBenchmarkOrFactual && !/FINAL ANSWER:\s*\S+/i.test(extractedFinText))) {
                finRes = null;
                finModel = orchestrator.modelRouter ? orchestrator.modelRouter.resolveModel('developer', 'fast') : (FAST_MODELS?.[0] || 'gemini-3.5-flash-lite');
                orchestrator.log(`⚡ [Hybrid Routing] Fallback tức thì sang FAST_MODEL [${finModel}] cho FINAL_SYNTHESIS`);
            }
        }

        // TẦNG 2: FAST_MODEL (gemini-3.5-flash-lite -> fallback pool, xoay model tức thì trên 503)
        if (!extractedFinText || (isBenchmarkOrFactual && !/FINAL ANSWER:\s*\S+/i.test(extractedFinText))) {
            const tier2Body = {
                ...finalizeBody,
                generationConfig: {
                    ...finalizeBody.generationConfig,
                    thinkingConfig: { thinkingLevel: 'MEDIUM' }
                }
            };
            finRes = await orchestrator._callModelApi({
                modelName: finModel,
                requestBody: tier2Body,
                externalSignal,
                timeoutMs: orchestrator?.config?.timeout || 600000,
                useCustomAi: isUsingCustomAi,
                context: payload?.context
            });
            orchestrator.log(`🔍 [Finalize] status=${finRes.status}, ok=${finRes.ok}, model=${finModel}`);
            let lastFinErrTxt = '';
            if (!finRes.ok) {
                try {
                    lastFinErrTxt = await finRes.clone().text();
                    orchestrator.log(`⚠️ [Finalize Error] ${lastFinErrTxt.slice(0, 300)}`);
                } catch (e) {}
            }
            let finAttempts = 0;
            const maxFinAttempts = Math.max(allKeys.length || 4, 4);
            while (!finRes.ok && (finRes.status === 429 || finRes.status === 503) && finAttempts < maxFinAttempts) {
                finAttempts++;
                const curKey = orchestrator.getEffectiveApiKey();
                if (orchestrator.modelRouter?.recordQuotaError) {
                    orchestrator.modelRouter.recordQuotaError(finModel, finRes.status, lastFinErrTxt, curKey);
                }
                const retryBody = finAttempts >= 2 ? {
                    ...tier2Body,
                    generationConfig: {
                        ...tier2Body.generationConfig,
                        thinkingConfig: { thinkingLevel: 'LOW' }
                    }
                } : tier2Body;

                // On HTTP 503, pivot model FIRST unless strictly pinned; on HTTP 429, rotate key staying on pinned model
                if (finRes.status === 503) {
                    if (!isStrictPinned) {
                        const fallbackModel = orchestrator.modelRouter ? orchestrator.modelRouter.getFallbackModel(finModel, finAttempts, curKey, allKeys) : (FAST_MODELS?.[0] || 'gemini-3.5-flash-lite');
                        if (fallbackModel && fallbackModel !== finModel) {
                            orchestrator.log(`⚠️ Finalize gặp HTTP 503 trên [${finModel}], xoay tức thì sang [${fallbackModel}] (lần ${finAttempts})...`);
                            finModel = fallbackModel;
                        }
                    } else {
                        orchestrator.log(`🛑 [FinalSynthesis StrictPin] Cố định model [${finModel}] dù gặp HTTP 503 (lần ${finAttempts}) — không xoay sang model khác.`);
                        orchestrator.rotateApiKey(finModel);
                    }
                    await new Promise(r => setTimeout(r, 800));
                    finRes = await orchestrator._callModelApi({
                        modelName: finModel,
                        requestBody: retryBody,
                        externalSignal,
                        timeoutMs: orchestrator?.config?.timeout || 600000,
                        useCustomAi: isUsingCustomAi,
                        maxApiRetries: 0,
                        context: payload?.context
                    });
                    if (finRes.ok) break;
                    try { lastFinErrTxt = await finRes.clone().text(); } catch (e) { lastFinErrTxt = ''; }
                    continue;
                }

                const backoff = Math.min(4000, 800 + finAttempts * 400);
                await new Promise(r => setTimeout(r, backoff));
                if (orchestrator.rotateApiKey(finModel)) {
                    const curKeyIdx = store ? store.currentKeyIndex : orchestrator.currentKeyIndex;
                    orchestrator.log(`🔄 Thử lại finalize với API Key dự phòng #${curKeyIdx + 1}...`);
                }
                finRes = await orchestrator._callModelApi({
                    modelName: finModel,
                    requestBody: retryBody,
                    externalSignal,
                    timeoutMs: orchestrator?.config?.timeout || 600000,
                    useCustomAi: isUsingCustomAi,
                    maxApiRetries: 0,
                    context: payload?.context
                });
                if (finRes.ok) break;
                try { lastFinErrTxt = await finRes.clone().text(); } catch (e) { lastFinErrTxt = ''; }
                if (orchestrator.modelRouter?.recordQuotaError && (finRes.status === 429 || finRes.status === 503)) {
                    orchestrator.modelRouter.recordQuotaError(finModel, finRes.status, lastFinErrTxt, orchestrator.getEffectiveApiKey());
                }
                const fallbackModel = isStrictPinned
                    ? null
                    : (orchestrator.modelRouter ? orchestrator.modelRouter.getFallbackModel(finModel, finAttempts, orchestrator.getEffectiveApiKey(), allKeys) : (FAST_MODELS?.[0] || 'gemini-3.5-flash-lite'));
                if (fallbackModel && fallbackModel !== finModel) {
                    const poolHealthyFb = orchestrator.modelRouter?.isModelAvailableInPool?.(fallbackModel, allKeys) !== false;
                    if (!poolHealthyFb && orchestrator.modelRouter?.getPoolCooldownWaitMs) {
                        const waitMs = orchestrator.modelRouter.getPoolCooldownWaitMs(allKeys);
                        orchestrator.log(`⏳ Finalize chờ ${Math.round(waitMs / 1000)}s hồi quota trước khi chuyển [${fallbackModel}]...`);
                        await new Promise(r => setTimeout(r, waitMs));
                    } else {
                        orchestrator.log(`⚠️ Finalize gặp HTTP ${finRes.status}, tự động xoay model sang [${fallbackModel}] (lần ${finAttempts})...`);
                    }
                    if (orchestrator.rotateApiKey) orchestrator.rotateApiKey(fallbackModel);
                    finModel = fallbackModel;
                    finRes = await orchestrator._callModelApi({
                        modelName: fallbackModel,
                        requestBody: retryBody,
                        externalSignal,
                        timeoutMs: orchestrator?.config?.timeout || 600000,
                        useCustomAi: isUsingCustomAi,
                        maxApiRetries: 0
                    });
                    if (!finRes.ok) {
                        try { lastFinErrTxt = await finRes.clone().text(); } catch (e) { lastFinErrTxt = ''; }
                        if (orchestrator.modelRouter?.recordQuotaError && (finRes.status === 429 || finRes.status === 503)) {
                            orchestrator.modelRouter.recordQuotaError(fallbackModel, finRes.status, lastFinErrTxt, orchestrator.getEffectiveApiKey());
                        }
                    }
                } else if (finRes.status === 429 && orchestrator.modelRouter?.getPoolCooldownWaitMs) {
                    const waitMs = orchestrator.modelRouter.getPoolCooldownWaitMs(allKeys);
                    orchestrator.log(`⏳ [Finalize Refill Brake] Tạm nghỉ ${Math.round(waitMs / 1000)}s để nạp lại hạn ngạch...`);
                    await new Promise(r => setTimeout(r, waitMs));
                    if (orchestrator.rotateApiKey) orchestrator.rotateApiKey(finModel);
                }
            }
        }

        if (extractedFinText && (!isBenchmarkOrFactual || /FINAL ANSWER:\s*\S+/i.test(extractedFinText))) {
            if (isBenchmarkOrFactual || /FINAL ANSWER:/i.test(extractedFinText) || extractedFinText.length > text.trim().length || !text.trim()) {
                text = extractedFinText;
            }
        } else if (finRes && finRes.ok) {
            const finData = await finRes.json();
            const finTokenMetrics = orchestrator._extractTokensFromResponseData(finData, finalizeBody, text);
            orchestrator._recordTokenUsage(finTokenMetrics);
            const finText = extractCandidateText(finData);
            if (finText) {
                if (isBenchmarkOrFactual || /FINAL ANSWER:/i.test(finText) || finText.length > text.trim().length || !text.trim()) {
                    text = finText;
                }
            } else if (extractedFinText) {
                text = extractedFinText;
            }
        } else if (extractedFinText) {
            text = extractedFinText;
        }
    } catch (finErr) {
        orchestrator.log(`⚠️ Finalize note: ${finErr.message}`);
    } finally {
        if (finSlot && orchestrator.modelRouter && typeof orchestrator.modelRouter.releaseDispatchSlot === 'function') {
            orchestrator.modelRouter.releaseDispatchSlot(500, finModel, finSlot.slotId);
        }
    }

    return { quotaDeferred: false, text: sanitizeFinalAnswerFormatting(text), finModel };
}

module.exports = {
    sanitizeFinalAnswerFormatting,
    buildSynthesisPrompt,
    runFinalSynthesis
};
