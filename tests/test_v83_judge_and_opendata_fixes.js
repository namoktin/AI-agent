/**
 * Suite 28: v8.3 Consensus Judge Hardening, Deadline Guard & Free $0 Open-Data APIs Verification
 * Tests:
 *  1. resolveJudgeMetaLabel automatically resolves "FINAL ANSWER: Trajectory 1" / "Attempt 2" to verbatim candidate answer
 *  2. isCleanConsensusCandidate rejects "Unknown", "Unavailable", "Unresolvable", and refusal sentences
 *  3. runConsensusJudge passes TAIL evidence (final hop), tool provenance, rejects Judge "Unknown" over concrete candidates, and enforces strict deadline guard
 *  4. Free $0 Open-Data adapters (Crossref DOI, OpenReview, Met Museum, World Bank) export cleanly & resolve live public records
 */
const assert = require('assert');
const {
    isCleanConsensusCandidate,
    resolveJudgeMetaLabel,
    summarizeExecutedTools,
    runConsensusJudge
} = require('../core/orchestrator/AdaptiveLoop');
const {
    searchDoiMetadataFree,
    searchOpenReviewFree,
    searchMetMuseumFree,
    searchWorldBankFree
} = require('../services/search_adapter');

async function runTests() {
    console.log('🧪 Running Suite 28: v8.3 Consensus Judge Hardening & Free Open-Data APIs...');

    // TEST 1: resolveJudgeMetaLabel fixes "FINAL ANSWER: Trajectory 1" -> actual answer
    {
        const pool = [
            { answer: '3.1.3.1; 1.11.1.7', response: 'FINAL ANSWER: 3.1.3.1; 1.11.1.7' },
            { answer: '3.', response: 'FINAL ANSWER: 3.' }
        ];
        const resolved1 = resolveJudgeMetaLabel('Trajectory 1 is complete.\nFINAL ANSWER: Trajectory 1', pool);
        assert(resolved1.endsWith('FINAL ANSWER: 3.1.3.1; 1.11.1.7'), `Expected verbatim Trajectory 1 value, got: ${resolved1}`);
        const resolved2 = resolveJudgeMetaLabel('Attempt 1 wins.\nFINAL ANSWER: Attempt 1', pool);
        assert(resolved2.endsWith('FINAL ANSWER: 3.1.3.1; 1.11.1.7'), `Expected verbatim Attempt 1 value, got: ${resolved2}`);
        const untouched = resolveJudgeMetaLabel('Direct answer.\nFINAL ANSWER: 42', pool);
        assert.strictEqual(untouched, 'Direct answer.\nFINAL ANSWER: 42');
        console.log('  ✅ Test 1 PASS: resolveJudgeMetaLabel maps Trajectory/Attempt labels to verbatim answer');
    }

    // TEST 2: isCleanConsensusCandidate rejects Unknown / Unavailable / refusal sentences
    {
        assert.strictEqual(isCleanConsensusCandidate('FINAL ANSWER: Unknown'), false, 'Unknown must be rejected');
        assert.strictEqual(isCleanConsensusCandidate('FINAL ANSWER: Unresolvable'), false, 'Unresolvable must be rejected');
        assert.strictEqual(isCleanConsensusCandidate('FINAL ANSWER: Therefore, reporting that the information is unavailable'), false, 'Unavailable refusal must be rejected');
        assert.strictEqual(isCleanConsensusCandidate('FINAL ANSWER: 6:41 PM'), true, 'Concrete time answer must pass');
        console.log('  ✅ Test 2 PASS: isCleanConsensusCandidate filters Unknown & refusal outputs cleanly');
    }

    // TEST 3: runConsensusJudge forwards TAIL evidence + tool provenance, fixes meta-label, and respects deadline guard
    {
        let capturedPrompt = '';
        const mockOrch = {
            log: () => {},
            _callModelApi: async ({ requestBody }) => {
                capturedPrompt = requestBody.contents[0].parts[0].text;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{ content: { parts: [{ text: 'Trajectory 1 ran Python.\nFINAL ANSWER: Trajectory 1' }] } }]
                    })
                };
            }
        };
        const longEvidence = 'EARLY_NOISE_'.repeat(300) + 'FINAL_HOP_VERIFIED_TOKEN_3_1_3_1';
        const trajs = [
            { answer: '3.1.3.1; 1.11.1.7', response: 'FINAL ANSWER: 3.1.3.1; 1.11.1.7', clean: true, evidenceSummary: longEvidence, toolsSummary: 'RUN_CODE x2, READ_URL x1', toolIterations: 3 },
            { answer: '9.9.9.9', response: 'FINAL ANSWER: 9.9.9.9', clean: true, evidenceSummary: 'guessed', toolsSummary: 'none (memory only)', toolIterations: 0 }
        ];
        const out = await runConsensusJudge(mockOrch, { question: 'What EC numbers?', trajectories: trajs, deadlineMs: Date.now() + 120000 });
        assert(capturedPrompt.includes('FINAL_HOP_VERIFIED_TOKEN_3_1_3_1'), 'Judge prompt MUST include TAIL of evidenceSummary (not truncated head!)');
        assert(capturedPrompt.includes('RUN_CODE x2, READ_URL x1'), 'Judge prompt MUST include executed tools summary');
        assert(out.response.endsWith('FINAL ANSWER: 3.1.3.1; 1.11.1.7'), `Judge meta-label must resolve verbatim, got: ${out.response}`);

        // Deadline guard test: when deadline is imminent (<15s), must immediately fallback to RUN_CODE trajectory without calling LLM
        let llmCalled = false;
        const tightOrch = { log: () => {}, _callModelApi: async () => { llmCalled = true; return { ok: false, status: 500 }; } };
        const fastOut = await runConsensusJudge(tightOrch, { question: 'Q?', trajectories: trajs, deadlineMs: Date.now() + 5000 });
        assert.strictEqual(llmCalled, false, 'Deadline guard must skip Judge LLM when <15s remain');
        assert.strictEqual(fastOut.mode, 'consensus_deadline_fallback');
        assert(fastOut.response.includes('3.1.3.1; 1.11.1.7'), 'Deadline fallback must prefer RUN_CODE-backed trajectory');
        console.log('  ✅ Test 3 PASS: Consensus Judge TAIL evidence, tool provenance, meta-label resolution & deadline guard');
    }

    // TEST 4: summarizeExecutedTools & Free $0 Open-Data APIs (Crossref DOI + Met Museum live smoke check)
    {
        const toolStr = summarizeExecutedTools([
            { role: 'user', parts: [{ functionResponse: { name: 'WEB_SEARCH', response: {} } }, { functionResponse: { name: 'RUN_CODE', response: {} } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'RUN_CODE', response: {} } }] }
        ]);
        assert.strictEqual(toolStr, 'WEB_SEARCH x1, RUN_CODE x2');

        assert.strictEqual(typeof searchDoiMetadataFree, 'function');
        assert.strictEqual(typeof searchOpenReviewFree, 'function');
        assert.strictEqual(typeof searchMetMuseumFree, 'function');
        assert.strictEqual(typeof searchWorldBankFree, 'function');

        // Live zero-key Crossref DOI resolution smoke check (standard public DOI)
        const doiRes = await searchDoiMetadataFree('Check book doi 10.2307/j.ctv9b2xdv');
        assert(doiRes && Array.isArray(doiRes.results) && doiRes.results.length >= 1, 'Crossref DOI resolver must return structured record');
        assert(doiRes.results[0].source === 'Crossref DOI');

        // Non-matching domain queries must fast-return null with zero wasted requests
        assert.strictEqual(await searchMetMuseumFree('random python sorting tutorial'), null);
        assert.strictEqual(await searchOpenReviewFree('weather in Tokyo'), null);
        assert.strictEqual(await searchWorldBankFree('chocolate cake recipe'), null);
        console.log(`  ✅ Test 4 PASS: Free $0 Open-Data APIs exported & verified (Crossref DOI resolved: "${doiRes.results[0].title.slice(0, 50)}")`);
    }

    console.log('\n🎉 Suite 28: ALL 4/4 v8.3 Consensus Judge & Free Open-Data tests PASSED!');
}

runTests().catch(err => {
    console.error('❌ Suite 28 FAILED:', err);
    process.exit(1);
});
