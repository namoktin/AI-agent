/**
 * Suite 26: v8.1 Level 2 APEX Core Architecture Verification
 * Tests:
 *  1. ModelRouter per-(model, key) daily RPD isolation (NEVER bans key for unrelated models!) + 3.1-flash-lite-preview in FALLBACK_POOL
 *  2. looksLikeCodeLeak catches hanging planning thoughts, [TOOL RESULT:], [TOOL FILE:], Query:, trailing |/: fragments
 *  3. sanitizeFinalAnswerFormatting strips leaked [TOOL RESULT: ...] envelopes cleanly (0 log leaks)
 *  4. shouldTriggerVerification catches zero-code calculus/Newton math & zero-code structured file (.xlsx/.pdb) tasks
 *  5. ContextCompactor preserves prior scratchpad cumulatively across multiple compactions
 *  6. Stage C Merged Evidence Recovery fires on hanging-thought Stage B output and merges Stage A + Stage B evidence
 */
const assert = require('assert');
const { ModelRouter } = require('../agents/ModelRouter');
const { FAST_MODELS } = require('../services/llm_client');
const { sanitizeFinalAnswerFormatting } = require('../core/orchestrator/FinalSynthesis');
const { looksLikeCodeLeak, shouldTriggerVerification, executeAdaptive } = require('../core/orchestrator/AdaptiveLoop');
const { compactConversationWithScratchpad } = require('../core/orchestrator/ContextCompactor');

async function runTests() {
    console.log('🧪 Running Suite 26: v8.1 Level 2 APEX Core Architecture...');

    // TEST 1: ModelRouter per-(model, key) daily RPD isolation
    {
        const router = new ModelRouter();
        assert(router.registry.FALLBACK_POOL.includes('gemini-3.1-flash-lite-preview'), 'FALLBACK_POOL must include gemini-3.1-flash-lite-preview');
        assert(FAST_MODELS.includes('gemini-3.1-flash-lite-preview'), 'FAST_MODELS must include gemini-3.1-flash-lite-preview');

        const keyA = 'AIzaSyFakeTestKeyA123456';
        const keyB = 'AIzaSyFakeTestKeyB654321';
        const googleDailyMsg = 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-3.6-flash, description: Generate content requests per day limit exceeded on Free Tier.';

        router.recordQuotaError('gemini-3.5-flash', 429, googleDailyMsg, keyA);

        // Key A must be cooled down for gemini-3.5-flash (>= 30 min, NOT overwritten to 60s!)
        assert.strictEqual(router.isModelAvailable('gemini-3.5-flash', keyA), false, 'keyA must be unavailable for gemini-3.5-flash');
        const cdUntil = router.modelCooldowns.get(`gemini-3.5-flash:${keyA.slice(-6)}`);
        assert(cdUntil - Date.now() > 1800000, `Daily cooldown must be preserved (>=30m), got ${Math.round((cdUntil - Date.now()) / 1000)}s`);

        // CRITICAL: Key A must NOT be banned globally or for gemini-3.5-flash-lite!
        assert.strictEqual(router.isKeyExhausted(keyA), false, 'Daily RPD on 3.5-flash must NOT ban entire keyA!');
        assert.strictEqual(router.isModelAvailable('gemini-3.5-flash-lite', keyA), true, 'keyA must remain 100% available for gemini-3.5-flash-lite!');
        assert.strictEqual(router.isModelAvailable('gemini-3.5-flash', keyB), true, 'keyB must remain available for gemini-3.5-flash');

        // getNextViableKey with targetModel should prefer keyB for gemini-3.5-flash
        const nextFor35 = router.getNextViableKey([keyA, keyB], 0, 'gemini-3.5-flash');
        assert.strictEqual(nextFor35.key, keyB, 'getNextViableKey should pick non-cooled keyB for gemini-3.5-flash');
        const nextForLite = router.getNextViableKey([keyA, keyB], 0, 'gemini-3.5-flash-lite');
        assert.strictEqual(nextForLite.key, keyA, 'getNextViableKey should keep using keyA for gemini-3.5-flash-lite');
        console.log('  ✅ Test 1 PASS: ModelRouter per-(model, key) daily RPD isolation + preview fallback pool');
    }

    // TEST 2: looksLikeCodeLeak catches hanging thoughts, tool envelopes, and fragments
    {
        assert.strictEqual(looksLikeCodeLeak("Let's do a search to confirm the exact count."), true, 'Must catch hanging planning sentence without FINAL ANSWER');
        assert.strictEqual(looksLikeCodeLeak("Let's write a quick python script to compute the area using the vertices"), true, 'Must catch planning script sentence');
        assert.strictEqual(looksLikeCodeLeak('[TOOL FILE: WEB_SEARCH]\nQuery: "Tri-Rail" schedule'), true, 'Must catch [TOOL FILE:] leak');
        assert.strictEqual(looksLikeCodeLeak('[TOOL RESULT: WEB_SEARCH]\n[{"title": "X"}]\n\nFINAL ANSWER: 170'), true, 'Must catch [TOOL RESULT:] leak');
        assert.strictEqual(looksLikeCodeLeak("FINAL ANSWER: Abs page 'ps' links: []"), true, 'Must catch empty-array stdout fragment');
        assert.strictEqual(looksLikeCodeLeak('FINAL ANSWER: Government |'), true, 'Must catch trailing-pipe table fragment');
        assert.strictEqual(looksLikeCodeLeak('FINAL ANSWER: - `debugElement`'), true, 'Must catch debugElement hallucination');
        assert.strictEqual(looksLikeCodeLeak('FINAL ANSWER: 1.456'), false, 'Clean numeric answer must NOT be flagged');
        assert.strictEqual(looksLikeCodeLeak('FINAL ANSWER: Here be dragons'), false, 'Clean string answer must NOT be flagged');
        console.log('  ✅ Test 2 PASS: looksLikeCodeLeak catches all Level 2 planning/tool/fragment leaks');
    }

    // TEST 3: sanitizeFinalAnswerFormatting eliminates [TOOL RESULT:] leaks
    {
        const leaky = '[TOOL RESULT: WEB_SEARCH]\n[{"title":"Penguin"}]\n\nBased on Wikipedia:\nFINAL ANSWER: 116';
        const cleaned = sanitizeFinalAnswerFormatting(leaky);
        assert(!cleaned.includes('[TOOL RESULT:'), 'Sanitizer must strip [TOOL RESULT:] envelope');
        assert(cleaned.includes('FINAL ANSWER: 116'), 'Sanitizer must preserve FINAL ANSWER line');
        console.log('  ✅ Test 3 PASS: sanitizeFinalAnswerFormatting removes [TOOL RESULT:] log leaks');
    }

    // TEST 4: shouldTriggerVerification catches zero-code math notation & structured files
    {
        const mathCheck = shouldTriggerVerification(
            "Given $x_0 = -5$ and $f(x) = x^3 + 4x^2 - 3x + 8$, what is the smallest $n$ where using Newton's Method $n = n+1$ after rounding to four decimal places?\nFINAL ANSWER: [YOUR ANSWER]",
            { response: 'FINAL ANSWER: 3', toolIterations: 0, conversationContents: [] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(mathCheck.verify, true, 'Must trigger verification for zero-code Newton/f(x) math task');

        const xlsxCheck = shouldTriggerVerification(
            'How many of these clients will be receiving the sunset awning design?\nFINAL ANSWER: [YOUR ANSWER]',
            { response: 'FINAL ANSWER: 4', toolIterations: 1, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'INSPECT_SPREADSHEET', response: {} } }] }] },
            { benchmark: 'GAIA', attachment: 'C:\\data\\clients.xlsx' }
        );
        assert.strictEqual(xlsxCheck.verify, true, 'Must trigger verification when .xlsx task did not run Python RUN_CODE');
        assert.strictEqual(xlsxCheck.reason, 'unverified_structured_file_zero_code');

        const pdbWithCodeCheck = shouldTriggerVerification(
            'Calculate distance in Angstroms.\nFINAL ANSWER: [YOUR ANSWER]',
            { response: 'FINAL ANSWER: 1.456', toolIterations: 1, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'RUN_CODE', response: { stdout: '1.456' } } }] }] },
            { benchmark: 'GAIA', attachment: 'C:\\data\\5wb7.pdb' }
        );
        assert.strictEqual(pdbWithCodeCheck.verify, false, 'Structured file task WITH RUN_CODE must pass without unnecessary verify');
        console.log('  ✅ Test 4 PASS: Zero-code Newton math & structured file (.xlsx/.pdb) guards');
    }

    // TEST 5: ContextCompactor preserves prior scratchpad cumulatively across 2 compactions
    {
        const makePair = (toolName, text) => ([
            { role: 'model', parts: [{ functionCall: { name: toolName, args: {} } }] },
            { role: 'user', parts: [{ functionResponse: { name: toolName, response: { status: 'ok', data: text } } }] }
        ]);
        let conv = [{ role: 'user', parts: [{ text: 'Original Level 2 Question' }] }];
        conv.push(...makePair('WEB_SEARCH', 'HOP1_UNIQUE_FACT_ALPHA_1927 is critical evidence from step 1.'));
        for (let i = 0; i < 6; i++) conv.push(...makePair('READ_URL', `Step ${i + 2} intermediate document text content for testing.`));
        const c1 = compactConversationWithScratchpad(conv, 6);
        assert.strictEqual(c1.compacted, true, 'First compaction should succeed');
        const head1Text = c1.conversationContents[0].parts.map(p => p.text).join('\n');
        assert(head1Text.includes('HOP1_UNIQUE_FACT_ALPHA_1927'), 'First compaction must retain Hop 1 evidence');

        // Push 6 more turns and compact a second time
        const conv2 = [...c1.conversationContents];
        for (let i = 0; i < 6; i++) conv2.push(...makePair('ACADEMIC_SEARCH', `Step ${i + 10} scholarly evidence from second wave.`));
        const c2 = compactConversationWithScratchpad(conv2, 6);
        assert.strictEqual(c2.compacted, true, 'Second compaction should succeed');
        const head2Text = c2.conversationContents[0].parts.map(p => p.text).join('\n');
        assert(head2Text.includes('HOP1_UNIQUE_FACT_ALPHA_1927'), 'Second compaction MUST preserve Hop 1 evidence cumulatively!');
        assert(head2Text.includes('scholarly evidence'), 'Second compaction must also capture ACADEMIC_SEARCH evidence!');
        console.log('  ✅ Test 5 PASS: ContextCompactor cumulative scratchpad + ACADEMIC_SEARCH retention');
    }

    // TEST 6: Stage C Merged Evidence Recovery fires on hanging thought and merges Stage A + B evidence
    {
        let synthesisConvLen = 0;
        let callCount = 0;
        const mockOrch = {
            log: () => {},
            getStats: () => ({ agentCalls: callCount }),
            asyncLocalStorage: { getStore: () => null },
            apiKeys: ['fakeKey1'],
            modelRouter: {
                isModelAvailable: () => true,
                resolveModel: () => 'gemini-3.5-flash-lite',
                acquireDispatchSlot: async () => ({ granted: true, slotId: 's1' }),
                releaseDispatchSlot: () => {}
            },
            _extractAllToolEvidence: (conv) => {
                synthesisConvLen = conv.length;
                return conv.map(c => JSON.stringify(c)).join('\n');
            },
            _extractTokensFromResponseData: () => ({ totalTokens: 100 }),
            _recordTokenUsage: () => {},
            callAgent: async (_role, payload) => {
                callCount++;
                if (callCount === 1) {
                    // Stage A leaks hanging thought
                    return {
                        response: "Let's do a search to find the answer.",
                        toolIterations: 2,
                        conversationContents: [
                            { role: 'user', parts: [{ text: 'Q' }] },
                            { role: 'user', parts: [{ functionResponse: { name: 'WEB_SEARCH', response: { data: 'StageA_Fact' } } }] }
                        ]
                    };
                }
                // Stage B also leaks hanging thought
                return {
                    response: "Let's write a quick python script to compute this.",
                    toolIterations: 2,
                    conversationContents: [
                        { role: 'user', parts: [{ functionResponse: { name: 'READ_URL', response: { data: 'StageB_Fact_1927' } } }] }
                    ]
                };
            },
            _callModelApi: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [{ content: { parts: [{ text: 'FINAL ANSWER: 1927' }] }, finishReason: 'STOP' }]
                })
            })
        };

        const out = await executeAdaptive(mockOrch, 'What year?\nFINAL ANSWER: [YOUR ANSWER]', { benchmark: 'GAIA', level: 2, enableConsensus: false });
        assert.strictEqual(out.result, 'FINAL ANSWER: 1927', `Stage C must recover clean FINAL ANSWER, got: ${out.result}`);
        assert.strictEqual(synthesisConvLen, 3, `Stage C must merge Stage A (2) + Stage B (1) = 3 turns, got: ${synthesisConvLen}`);
        console.log('  ✅ Test 6 PASS: Stage C Merged Evidence Recovery rescues hanging Stage A+B thoughts');
    }

    console.log('\n🎉 Suite 26: ALL 6/6 v8.1 Level 2 APEX Architecture tests PASSED!');
}

runTests().catch(err => {
    console.error('❌ Suite 26 FAILED:', err);
    process.exit(1);
});
