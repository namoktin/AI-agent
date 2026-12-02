/**
 * Suite 23: v7.5 APEX First-Principles Architecture Upgrades Verification
 * Verifies:
 *  1. web_reader.normalizeAsOfDateToIso converts year/month/date strings into MediaWiki UTC timestamps
 *  2. ToolExecutor exposes asOfDate on READ_URL and authorName + sortBy on ACADEMIC_SEARCH
 *  3. AdaptiveLoop detects unit-magnitude mismatches ("how many thousand" -> 17000 vs 17), multilingual refusals, zero-code riddles/geo/chess, and zero-tool factual lookups
 *  4. AdaptiveLoop Stage C NEVER hijacks raw stdout garbage (yt-dlp / img.size) as FINAL ANSWER, and instead runs clean LLM synthesis
 *  5. FinalSynthesis prompt enforces unit-scale / magnitude division rules
 *  6. search_adapter exports searchAuthorBibliographyFree for chronological publication retrieval
 */
const assert = require('assert');
const { normalizeAsOfDateToIso } = require('../services/web_reader');
const { searchAuthorBibliographyFree } = require('../services/search_adapter');
const { ToolExecutor } = require('../agents/ToolExecutor');
const { shouldTriggerVerification, executeAdaptive } = require('../core/orchestrator/AdaptiveLoop');
const { buildSynthesisPrompt } = require('../core/orchestrator/FinalSynthesis');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 23: v7.5 APEX FIRST-PRINCIPLES ARCHITECTURE UPGRADES');
    console.log('===============================================================\n');

    let passed = 0;
    let total = 0;
    async function test(name, fn) {
        total++;
        try {
            await fn();
            passed++;
            console.log(`  ✅ [PASS] ${name}`);
        } catch (err) {
            console.error(`  ❌ [FAIL] ${name}: ${err.message}`);
        }
    }

    await test('1. normalizeAsOfDateToIso normalizes year, year-month, and full date cleanly', async () => {
        assert.strictEqual(normalizeAsOfDateToIso('2022'), '2022-12-31T23:59:59Z');
        assert.strictEqual(normalizeAsOfDateToIso('2022-02'), '2022-02-28T23:59:59Z');
        assert.strictEqual(normalizeAsOfDateToIso('2023-08-21'), '2023-08-21T23:59:59Z');
        assert.strictEqual(normalizeAsOfDateToIso(''), null);
        assert.strictEqual(typeof searchAuthorBibliographyFree, 'function');
    });

    await test('2. ToolExecutor focusedAnalytical schema exposes asOfDate (READ_URL) & authorName/sortBy (ACADEMIC_SEARCH)', async () => {
        const exec = new ToolExecutor('http://127.0.0.1:3000');
        const defs = exec.getToolDefinitions({ focusedAnalytical: true });
        const readUrl = defs.find(t => t.name === 'READ_URL');
        const acad = defs.find(t => t.name === 'ACADEMIC_SEARCH');
        assert.ok(readUrl && readUrl.parameters.properties.asOfDate, 'READ_URL must expose asOfDate');
        assert.ok(acad && acad.parameters.properties.authorName && acad.parameters.properties.sortBy, 'ACADEMIC_SEARCH must expose authorName & sortBy');
    });

    await test('3. AdaptiveLoop catches unit-magnitude mismatch ("how many thousand") & passes scaled value', async () => {
        const unscaled = shouldTriggerVerification(
            'How many thousand hours would it take to travel the distance? FINAL ANSWER:',
            { response: 'FINAL ANSWER: 17000', toolIterations: 2, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'RUN_CODE', response: {} } }] }] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(unscaled.verify, true);
        assert.strictEqual(unscaled.reason, 'constraint_violation_unit_magnitude');

        const scaled = shouldTriggerVerification(
            'How many thousand hours would it take to travel the distance? FINAL ANSWER:',
            { response: 'FINAL ANSWER: 17', toolIterations: 2, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'RUN_CODE', response: {} } }] }] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(scaled.verify, false);
    });

    await test('4. AdaptiveLoop catches Vietnamese/English negative refusals, zero-code riddles, and zero-tool factual lookups', async () => {
        const viRefusal = shouldTriggerVerification(
            'Who was the recipient from a country that no longer exists? FINAL ANSWER:',
            { response: 'FINAL ANSWER: Vì không có dữ liệu nào khớp với các tiêu chí đã nêu, câu trả lời là không có', toolIterations: 2, conversationContents: [] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(viRefusal.verify, true);
        assert.strictEqual(viRefusal.reason, 'unresolved_refusal_or_insufficient');

        const zeroCodeRiddle = shouldTriggerVerification(
            'In the game show "Pick That Ping-Pong", which box guarantees winning? FINAL ANSWER:',
            { response: 'FINAL ANSWER: 100', toolIterations: 1, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'WEB_SEARCH', response: {} } }] }] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(zeroCodeRiddle.verify, true);
        assert.strictEqual(zeroCodeRiddle.reason, 'unverified_constraint_or_spatial_puzzle_zero_code');

        const zeroToolFact = shouldTriggerVerification(
            'In the Scikit-Learn July 2017 changelog, what base predictor received a bug fix? FINAL ANSWER:',
            { response: 'FINAL ANSWER: LabelPropagation', toolIterations: 0, conversationContents: [] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(zeroToolFact.verify, true);
        assert.strictEqual(zeroToolFact.reason, 'unverified_factual_zero_tools');
    });

    await test('5. AdaptiveLoop Stage C NEVER scrapes raw yt-dlp/img.size stdout lines as FINAL ANSWER', async () => {
        let stageCCalled = false;
        const mockOrch = {
            log: () => {},
            apiKeys: ['k1'],
            currentKeyIndex: 0,
            asyncLocalStorage: { getStore: () => null },
            getStats: () => ({ agentCalls: 2 }),
            modelRouter: {
                isModelAvailable: () => true,
                resolveModel: () => 'gemini-3.5-flash-lite',
                acquireDispatchSlot: async () => ({ granted: true, slotId: 's1' }),
                releaseDispatchSlot: () => {}
            },
            _extractAllToolEvidence: () => 'Video frames inspected: maximum 3 bird species visible simultaneously.\nDeleting original file video.mp4.f398.mp4 (pass -k to keep)',
            _extractToolOutputText: () => 'Deleting original file video.mp4.f398.mp4 (pass -k to keep)',
            _extractTokensFromResponseData: () => ({ totalTokens: 50 }),
            _recordTokenUsage: () => {},
            _isInvalidTelemetryOrLink: () => false,
            rotateApiKey: () => false,
            getEffectiveApiKey: () => 'k1',
            callAgent: async () => ({
                response: '',
                toolIterations: 2,
                conversationContents: [
                    { role: 'user', parts: [{ text: 'How many bird species? FINAL ANSWER:' }] },
                    { role: 'user', parts: [{ functionResponse: { name: 'RUN_CMD', response: { content: { data: 'Deleting original file video.mp4.f398.mp4 (pass -k to keep)' } } } }] }
                ]
            }),
            _callModelApi: async () => {
                stageCCalled = true;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{ content: { parts: [{ text: 'FINAL ANSWER: 3' }] } }]
                    })
                };
            }
        };

        const out = await executeAdaptive(mockOrch, 'How many bird species are on camera simultaneously? FINAL ANSWER:', { benchmark: 'GAIA' });
        assert.strictEqual(stageCCalled, true, 'Stage C clean synthesis must run when Stage A/B return empty');
        assert.strictEqual(out.result, 'FINAL ANSWER: 3', 'Must NOT leak yt-dlp raw stdout line');
    });

    await test('6. FinalSynthesis prompt enforces unit-scale / magnitude rules', async () => {
        const prompt = buildSynthesisPrompt('How many thousand hours?', true);
        assert.ok(/how many thousand/i.test(prompt) && /divide/i.test(prompt));
    });

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE 23: ${passed}/${total} TESTS PASS (${((passed / total) * 100).toFixed(1)}%)`);
    console.log('===============================================================');
    if (passed < total) process.exit(1);
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
