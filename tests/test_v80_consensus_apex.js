/**
 * Suite 25: v8.0 APEX Consensus Engine & Anti-429 Architecture Verification
 * Verifies:
 *  1. answersMatchForConsensus & normalizeAnswerForConsensus handle case, punctuation, articles, and float/int equivalence
 *  2. looksLikeCodeLeak catches Python variable assignments (end_cell = (r, c)) and hanging thoughts ("Wait, let's...")
 *  3. executeAdaptive with enableConsensus=true early-exits on 2/2 agreement without wasting Path 3
 *  4. executeAdaptive with enableConsensus=true triggers Path 3 Tie-Breaker on 1 vs 2 disagreement and picks 2/3 majority winner
 *  5. runConsensusJudge invokes Evidence Judge LLM cleanly on 3-way split
 *  6. ModelRouter FALLBACK_POOL prioritizes strong gemini-3-flash-preview ahead of -lite models
 */
const assert = require('assert');
const {
    looksLikeCodeLeak,
    answersMatchForConsensus,
    executeAdaptive,
    runConsensusJudge
} = require('../core/orchestrator/AdaptiveLoop');
const { ModelRouter } = require('../agents/ModelRouter');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 25: v8.0 APEX CONSENSUS ENGINE & ANTI-429 UPGRADES');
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

    await test('1. answersMatchForConsensus matches case, articles, and numeric formatting cleanly', async () => {
        assert.strictEqual(answersMatchForConsensus('Right', 'right'), true);
        assert.strictEqual(answersMatchForConsensus('17.0', '17'), true);
        assert.strictEqual(answersMatchForConsensus('16,000', '16000'), true);
        assert.strictEqual(answersMatchForConsensus('The Castle', 'THE CASTLE.'), true);
        assert.strictEqual(answersMatchForConsensus('CUB', 'PAN'), false);
    });

    await test('2. looksLikeCodeLeak catches variable assignment & hanging thought leaks', async () => {
        assert.strictEqual(looksLikeCodeLeak('FINAL ANSWER: end_cell = (r, c)'), true);
        assert.strictEqual(looksLikeCodeLeak("FINAL ANSWER: Wait, let's run a quick python script"), true);
        assert.strictEqual(looksLikeCodeLeak('FINAL ANSWER: F478A7'), false);
    });

    await test('3. Adaptive Consensus early-exits on 2/2 agreement (only 2 agent calls, zero Path 3)', async () => {
        let calls = 0;
        const mockOrch = {
            log: () => {},
            rotateApiKey: () => true,
            getStats: () => ({ agentCalls: calls }),
            callAgent: async () => {
                calls++;
                return { response: 'FINAL ANSWER: 519', toolIterations: 2, conversationContents: [] };
            }
        };
        const out = await executeAdaptive(mockOrch, 'How many at bats? FINAL ANSWER:', { benchmark: 'GAIA', enableConsensus: true });
        assert.strictEqual(calls, 2, 'Must run Path 1 + Path 2 and skip Path 3 on 2/2 agreement');
        assert.strictEqual(out.mode, 'consensus_agree_2of2');
        assert.strictEqual(out.result, 'FINAL ANSWER: 519');
    });

    await test('4. Adaptive Consensus runs Path 3 Tie-Breaker on disagreement & selects 2/3 majority', async () => {
        const outputs = ['FINAL ANSWER: PAN', 'FINAL ANSWER: CUB', 'FINAL ANSWER: CUB'];
        let idx = 0;
        const mockOrch = {
            log: () => {},
            rotateApiKey: () => true,
            getStats: () => ({ agentCalls: idx }),
            callAgent: async () => ({
                response: outputs[idx++],
                toolIterations: 2,
                conversationContents: []
            })
        };
        const out = await executeAdaptive(mockOrch, 'Which IOC code? FINAL ANSWER:', { benchmark: 'GAIA', enableConsensus: true });
        assert.strictEqual(idx, 3, 'Must trigger Path 3 Tie-Breaker when Path 1 != Path 2');
        assert.strictEqual(out.mode, 'consensus_majority_2of3');
        assert.strictEqual(out.result, 'FINAL ANSWER: CUB');
    });

    await test('5. runConsensusJudge invokes Evidence Judge LLM on 3-way split', async () => {
        let judgeInvoked = false;
        const mockOrch = {
            log: () => {},
            modelRouter: { isModelAvailable: () => true },
            _callModelApi: async () => {
                judgeInvoked = true;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{ content: { parts: [{ text: 'Evidence confirms Trajectory 2.\nFINAL ANSWER: Guatemala' }] } }]
                    })
                };
            }
        };
        const out = await runConsensusJudge(mockOrch, {
            question: 'Which country? FINAL ANSWER:',
            trajectories: [
                { answer: 'Germany', response: 'FINAL ANSWER: Germany', evidenceSummary: 'guessed', clean: true },
                { answer: 'Guatemala', response: 'FINAL ANSWER: Guatemala', evidenceSummary: 'Primary BASE record: country=Guatemala', clean: true },
                { answer: 'Indonesia', response: 'FINAL ANSWER: Indonesia', evidenceSummary: 'unrelated snippet', clean: true }
            ]
        });
        assert.strictEqual(judgeInvoked, true);
        assert.strictEqual(out.mode, 'consensus_judge_adjudicated');
        assert.ok(/FINAL ANSWER:\s*Guatemala/i.test(out.response));
    });

    await test('6. ModelRouter FALLBACK_POOL prioritizes gemini-3-flash-preview ahead of -lite models', async () => {
        const mr = new ModelRouter();
        const pool = mr.registry.FALLBACK_POOL;
        const previewIdx = pool.indexOf('gemini-3-flash-preview');
        const liteIdx = pool.indexOf('gemini-3.5-flash-lite');
        assert.ok(previewIdx >= 0 && liteIdx >= 0 && previewIdx < liteIdx, `Expected 3-flash-preview (${previewIdx}) before 3.5-flash-lite (${liteIdx})`);
    });

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE 25: ${passed}/${total} TESTS PASS (${((passed / total) * 100).toFixed(1)}%)`);
    console.log('===============================================================');
    if (passed < total) process.exit(1);
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
