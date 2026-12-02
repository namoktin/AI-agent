/**
 * core/orchestrator/ContextCompactor.js
 * Structured Rolling Context Compaction with Verbatim `verified_state` Scratchpad (v6.0).
 * Fixes:
 *  - Properly unwraps `functionResponse.response.content` envelope used by AgentOrchestrator
 *  - Preserves verbatim stdout from computational tools + key factual excerpts from web/doc/media tools
 *  - NEVER injects a fake Vietnamese `role: 'model'` acknowledgement turn (eliminates final-answer leakage)
 */

function unwrapFunctionResponse(resp) {
    if (!resp) return {};
    if (typeof resp === 'string') return { data: resp };
    if (typeof resp === 'object' && resp.content !== undefined) {
        return (resp.content && typeof resp.content === 'object') ? resp.content : { data: String(resp.content) };
    }
    return resp;
}

/**
 * Extract verbatim verified facts, URLs, and artifact paths from conversation turns.
 */
function extractVerifiedState(turns = []) {
    const artifacts = new Set();
    const urls = new Set();
    const computedFacts = [];
    const keyEvidence = [];
    const stepSummaries = [];

    const urlRegex = /https?:\/\/[^\s"'<>)\]]+/gi;
    const artifactRegex = /(?:[A-Za-z]:\\[^\s"'<>|]+\.(?:txt|json|csv|md|py|js|xlsx|pdf|png|jpg|mp3|mp4|html)|output[\\/][^\s"'<>|]+)/gi;

    for (let i = 0; i < turns.length; i++) {
        const turn = turns[i];
        if (!turn || !Array.isArray(turn.parts) || turn.isSystemScratchpad) continue;

        for (const p of turn.parts) {
            if (p.functionCall) {
                const argsStr = JSON.stringify(p.functionCall.args || {});
                (argsStr.match(urlRegex) || []).forEach(u => urls.add(u.replace(/[.,;]+$/, '')));
                (argsStr.match(artifactRegex) || []).forEach(a => artifacts.add(a));
            }
            if (p.functionResponse) {
                const name = p.functionResponse.name || 'TOOL';
                const respObj = unwrapFunctionResponse(p.functionResponse.response);

                // Preserve explicit artifacts list verbatim
                if (Array.isArray(respObj.artifacts)) {
                    respObj.artifacts.forEach(a => { if (a) artifacts.add(String(a)); });
                }
                if (respObj.filePath) artifacts.add(String(respObj.filePath));
                if (respObj.path) artifacts.add(String(respObj.path));
                if (respObj.artifact_path) artifacts.add(String(respObj.artifact_path));

                const rawPayload = respObj.data ?? respObj.result ?? respObj.output ?? respObj.text ?? '';
                const dataStr = typeof rawPayload === 'string'
                    ? rawPayload
                    : JSON.stringify(rawPayload || '');

                (dataStr.match(urlRegex) || []).slice(0, 10).forEach(u => urls.add(u.replace(/[.,;]+$/, '')));
                (dataStr.match(artifactRegex) || []).slice(0, 10).forEach(a => artifacts.add(a));

                // Preserve verbatim stdout for computational tools (RUN_CODE / RUN_CMD / INSPECT_SPREADSHEET)
                const isErr = respObj.status === 'error' || respObj.success === false;
                if (/^(?:RUN_CODE|PYTHON|CODE_INTERPRETER|RUN_CMD|INSPECT_SPREADSHEET)$/i.test(name) && !isErr) {
                    const cleanOut = dataStr.trim();
                    if (cleanOut) {
                        computedFacts.push(`[${name}] ${cleanOut.slice(0, 1200)}`);
                    }
                } else if (/^(?:READ_URL|SEARCH_ARTIFACT|INSPECT_DOCUMENT|INSPECT_FILE|INSPECT_MEDIA|ANALYZE_IMAGE|GET_MEDIA_TRANSCRIPT|BROWSE_WEB|WEB_SEARCH|ACADEMIC_SEARCH)$/i.test(name) && !isErr) {
                    const cleanOut = dataStr.trim();
                    if (cleanOut && cleanOut.length > 20) {
                        keyEvidence.push(`[${name}] ${cleanOut.slice(0, 900)}`);
                    }
                }

                const summaryLine = respObj.summary || `${name}: ${respObj.status || (isErr ? 'error' : 'ok')} (${dataStr.length} chars)`;
                stepSummaries.push(`- ${name}: ${String(summaryLine).slice(0, 200)}`);
            }
        }
    }

    return {
        verified_facts: computedFacts.slice(-14),
        key_evidence: keyEvidence.slice(-12),
        urls: Array.from(urls).slice(-20),
        artifacts: Array.from(artifacts).slice(-20),
        compacted_steps: stepSummaries.slice(-24)
    };
}

/**
 * Compact conversationContents after every N tool iterations while keeping
 * Turn 0 (original user prompt), cumulative verbatim `verified_state` scratchpad, and the latest `keepTailTurns` intact.
 * Ensures valid alternating user/model turn sequence without injecting a fake assistant answer turn.
 */
function compactConversationWithScratchpad(conversationContents, keepTailTurns = 8) {
    if (!Array.isArray(conversationContents) || conversationContents.length <= keepTailTurns + 2) {
        return { compacted: false, conversationContents, verifiedState: null };
    }

    // Ensure tail starts on a 'model' turn so Turn 0 ('user') -> tail[0] ('model') stays strictly alternating
    let splitIdx = conversationContents.length - keepTailTurns;
    while (splitIdx > 1 && conversationContents[splitIdx]?.role !== 'model') {
        splitIdx--;
    }
    if (splitIdx <= 1) {
        return { compacted: false, conversationContents, verifiedState: null };
    }

    const head = conversationContents[0];
    const middle = conversationContents.slice(1, splitIdx);
    const tail = conversationContents.slice(splitIdx);

    // v8.1 Fix: Preserve prior scratchpad summary cumulatively across multiple compactions instead of discarding earlier hops!
    const priorScratchpads = Array.isArray(head?.parts)
        ? head.parts.filter(p => p?.text && p.text.startsWith('=== VERIFIED_STATE SCRATCHPAD')).map(p => p.text)
        : [];
    const priorDigest = priorScratchpads.length > 0
        ? `\n\n--- PRIOR COMPACTED HOPS (PRESERVED) ---\n${priorScratchpads[priorScratchpads.length - 1].slice(0, 6000)}`
        : '';

    const verifiedState = extractVerifiedState(middle);
    const scratchpadBlock = [
        '=== VERIFIED_STATE SCRATCHPAD (PRESERVED VERBATIM — DO NOT DISCARD) ===',
        `verified_facts:\n${verifiedState.verified_facts.length > 0 ? verifiedState.verified_facts.join('\n') : '(none yet)'}`,
        `key_evidence:\n${verifiedState.key_evidence.length > 0 ? verifiedState.key_evidence.join('\n') : '(none yet)'}`,
        `artifacts:\n${verifiedState.artifacts.length > 0 ? verifiedState.artifacts.map(a => `- ${a}`).join('\n') : '(none yet)'}`,
        `urls:\n${verifiedState.urls.length > 0 ? verifiedState.urls.map(u => `- ${u}`).join('\n') : '(none yet)'}`,
        `compacted_earlier_steps:\n${verifiedState.compacted_steps.join('\n')}`,
        priorDigest ? priorDigest : '',
        '=== END VERIFIED_STATE ==='
    ].filter(Boolean).join('\n\n');

    // Merge cumulative scratchpad cleanly into a fresh clone of Turn 0 (user) — ZERO synthetic model turns!
    const headParts = Array.isArray(head?.parts) ? head.parts.filter(p => !(p?.text && p.text.startsWith('=== VERIFIED_STATE SCRATCHPAD'))) : [];
    const updatedHead = {
        ...head,
        role: 'user',
        parts: [
            ...headParts,
            { text: scratchpadBlock }
        ]
    };

    const compactedTurns = [
        updatedHead,
        ...tail
    ];

    return {
        compacted: true,
        removedTurns: middle.length,
        conversationContents: compactedTurns,
        verifiedState
    };
}

module.exports = {
    unwrapFunctionResponse,
    extractVerifiedState,
    compactConversationWithScratchpad
};
