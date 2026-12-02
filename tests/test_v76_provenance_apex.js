/**
 * Suite 24: v7.6 Provenance-Grounded APEX Architecture Upgrades Verification
 * Verifies:
 *  1. Ungrounded Final-Hop Provenance Guard catches hallucinated answers absent from tool outputs & passes grounded answers
 *  2. List Format Constraint Guard catches colon headers, missing commas, and whitespace violations on comma-separated lists
 *  3. Integer-unit guaranteed payoff sanity check catches fractional decimals (e.g. 12333.33) on integer-unit minimax questions
 *  4. Global Task Wall-Clock Deadline skips Stage B when < 65s remains so total execution never hits 480s timeout
 *  5. Gemini 3 Thinking generationConfig removes topK/topP greedy lock and guarantees >= 16384 maxOutputTokens
 */
const assert = require('assert');
const { checkAnswerProvenance, shouldTriggerVerification, executeAdaptive } = require('../core/orchestrator/AdaptiveLoop');
const { AgentOrchestrator } = require('../agents/AgentOrchestrator');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 24: v7.6 PROVENANCE-GROUNDED APEX UPGRADES');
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

    await test('1. checkAnswerProvenance catches hallucinated final-hop entities & passes verbatim grounded answers', async () => {
        const conv = [
            {
                role: 'user',
                parts: [{
                    functionResponse: {
                        name: 'WEB_SEARCH',
                        response: { content: { data: 'Mary & Tito Cafe in Albuquerque was featured in Five Hundred Things To Eat Before It Is Too Late.' } }
                    }
                }]
            }
        ];
        const hallucinated = checkAnswerProvenance(
            'What was the complete title of the book recommending the restaurant? FINAL ANSWER:',
            'The Best Thing I Ever Ate: Over One Hundred Chefs',
            conv,
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(hallucinated.grounded, false);
        assert.strictEqual(hallucinated.reason, 'ungrounded_final_hop_answer');

        const grounded = checkAnswerProvenance(
            'What was the complete title of the book recommending the restaurant? FINAL ANSWER:',
            "Five Hundred Things To Eat Before It's Too Late",
            conv,
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(grounded.grounded, true);
    });

    await test('2. shouldTriggerVerification catches list-format colon headers & whitespace violations', async () => {
        const colonHeader = shouldTriggerVerification(
            'As a comma separated list with no whitespace, provide all the fractions. FINAL ANSWER:',
            { response: 'FINAL ANSWER: The answers to the sample problems (simplified):', toolIterations: 1, conversationContents: [] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(colonHeader.verify, true);
        assert.strictEqual(colonHeader.reason, 'constraint_violation_list_format');

        const validList = shouldTriggerVerification(
            'As a comma separated list with no whitespace, provide all the fractions. FINAL ANSWER:',
            { response: 'FINAL ANSWER: 3/4,1/4,1/2', toolIterations: 1, conversationContents: [] },
            { benchmark: 'GAIA', attachment: 'img.png' }
        );
        assert.strictEqual(validList.verify, false);
    });

    await test('3. shouldTriggerVerification catches non-integer decimal on integer-unit guaranteed minimum money', async () => {
        const res = shouldTriggerVerification(
            'The host has 30 coins, each worth $1,000. What is the minimum amount of money he can win? FINAL ANSWER:',
            { response: 'FINAL ANSWER: 12333.33', toolIterations: 2, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'RUN_CODE', response: {} } }] }] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(res.verify, true);
        assert.strictEqual(res.reason, 'constraint_violation_integer_payoff');

        const cleanInt = shouldTriggerVerification(
            'The host has 30 coins, each worth $1,000. What is the minimum amount of money he can win? FINAL ANSWER:',
            { response: 'FINAL ANSWER: 16000', toolIterations: 2, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'RUN_CODE', response: {} } }] }] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(cleanInt.verify, false);
    });

    await test('4. Global Task Deadline skips Stage B when insufficient time remains (prevents 480s timeouts)', async () => {
        let callCount = 0;
        const mockOrch = {
            log: () => {},
            getStats: () => ({ agentCalls: callCount }),
            callAgent: async () => {
                callCount++;
                // Simulate Stage A returning an answer that would normally trigger Stage B (refusal),
                // but with taskBudgetMs=1000ms (< 65s remaining), Stage B MUST be skipped!
                return { response: 'FINAL ANSWER: Unable to determine', toolIterations: 1, conversationContents: [] };
            }
        };
        const out = await executeAdaptive(
            mockOrch,
            'Hard task FINAL ANSWER:',
            { benchmark: 'GAIA', taskBudgetMs: 1000 }
        );
        assert.strictEqual(callCount, 1, 'Stage B must be skipped when < 65s left before global deadline');
        assert.strictEqual(out.mode, 'adaptive_standard');
    });

    await test('5. _callModelApi strips topK/topP greedy lock & enforces temperature=1.0 + >=16384 maxOutputTokens on Gemini 3 Thinking models', async () => {
        let capturedBody = null;
        const orch = new AgentOrchestrator('test_key_v76', {
            fetch: async (url, opts) => {
                capturedBody = JSON.parse(opts.body);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] })
                };
            }
        });
        await orch._callModelApi({
            modelName: 'gemini-3.5-flash',
            requestBody: {
                contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
                tools: [{ functionDeclarations: [{ name: 'WEB_SEARCH' }] }],
                generationConfig: { temperature: 0.0, topK: 1, topP: 0.1, maxOutputTokens: 4096 }
            }
        });
        assert.strictEqual(capturedBody.generationConfig.topK, undefined, 'topK must be removed on Gemini 3 Thinking models');
        assert.strictEqual(capturedBody.generationConfig.topP, undefined, 'topP must be removed on Gemini 3 Thinking models');
        assert.ok(capturedBody.generationConfig.temperature > 0 && capturedBody.generationConfig.temperature <= 1.0, 'temperature must be non-greedy (0.3..1.0) on Gemini 3 Thinking models');
        assert.ok(capturedBody.generationConfig.maxOutputTokens >= 16384, 'maxOutputTokens must be >= 16384');
        assert.ok(['LOW', 'MEDIUM'].includes(capturedBody.generationConfig.thinkingConfig.thinkingLevel), 'Tool steps must use LOW/MEDIUM thinking');
    });

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE 24: ${passed}/${total} TESTS PASS (${((passed / total) * 100).toFixed(1)}%)`);
    console.log('===============================================================');
    if (passed < total) process.exit(1);
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
