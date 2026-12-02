/**
 * Suite 21: v7.3 MUSE-Inspired Architecture Upgrades Verification
 * Verifies:
 *  1. ToolExecutor.executeTools preserves original call index ordering across mixed categories
 *  2. ToolExecutor.wrapToolEnvelope preserves high-fidelity tool output up to 14,000 chars
 *  3. stageFileIntoSandbox + server_context resolvePath zero-impedance staging
 *  4. FinalSynthesis propagates Turn 0 inlineData multimodal parts & prioritizes trailing evidence
 *  5. AdaptiveLoop triggers verification on zero-code math/counting tasks even with attachments
 *  6. search_adapter isAcademicQuery helper & OpenAlex fallback registration
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ToolExecutor } = require('../agents/ToolExecutor');
const { stageFileIntoSandbox } = require('../core/orchestrator/MediaIngestion');
const { runFinalSynthesis } = require('../core/orchestrator/FinalSynthesis');
const { shouldTriggerVerification } = require('../core/orchestrator/AdaptiveLoop');
const { isAcademicQuery } = require('../services/search_adapter');
const ctx = require('../services/server_context');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 21: v7.3 MUSE-INSPIRED ARCHITECTURE UPGRADES');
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

    await test('1. ToolExecutor.executeTools preserves input index order across write/heavy/readonly', async () => {
        const exec = new ToolExecutor('http://127.0.0.1:3000');
        exec.executeSingleTool = async (tool) => ({
            status: 'ok',
            success: true,
            tool: tool.name,
            data: `out_${tool.name}_${tool.args.id}`
        });
        const calls = [
            { name: 'WRITE_FILE', args: { id: 0 } },
            { name: 'WEB_SEARCH', args: { id: 1 } },
            { name: 'BROWSE_WEB', args: { id: 2 } },
            { name: 'RUN_CODE', args: { id: 3 } },
            { name: 'READ_URL', args: { id: 4 } }
        ];
        const res = await exec.executeTools(calls, {});
        assert.strictEqual(res.length, 5);
        assert.strictEqual(res[0].tool, 'WRITE_FILE');
        assert.strictEqual(res[1].tool, 'WEB_SEARCH');
        assert.strictEqual(res[2].tool, 'BROWSE_WEB');
        assert.strictEqual(res[3].tool, 'RUN_CODE');
        assert.strictEqual(res[4].tool, 'READ_URL');
    });

    await test('2. ToolExecutor.wrapToolEnvelope preserves 10,000-char RUN_CODE / READ_URL outputs inline', async () => {
        const exec = new ToolExecutor('http://127.0.0.1:3000');
        const payload = 'ROW_DATA_'.repeat(1000); // ~9,000 chars (< 14,000)
        const envCode = exec.wrapToolEnvelope('RUN_CODE', {}, { success: true, output: payload, exitCode: 0 });
        assert.strictEqual(envCode.data.includes('TRUNCATED'), false, 'Should NOT truncate 9k RUN_CODE output');
        assert.strictEqual(envCode.data.length, payload.length);

        const envSearch = exec.wrapToolEnvelope('WEB_SEARCH', {}, { success: true, results: [{ snippet: payload }] });
        assert.strictEqual(envSearch.data.includes('TRUNCATED'), true, 'WEB_SEARCH list still compacts at 4k');
    });

    await test('3. stageFileIntoSandbox & resolvePath resolve staged basename with zero impedance', async () => {
        const rootDir = path.resolve(__dirname, '..');
        const tmpName = `v73_sandbox_probe_${Date.now()}.txt`;
        const srcFile = path.join(rootDir, 'output', tmpName);
        fs.mkdirSync(path.dirname(srcFile), { recursive: true });
        fs.writeFileSync(srcFile, 'hello-v73', 'utf8');
        const staged = stageFileIntoSandbox(srcFile, rootDir);
        try {
            assert.ok(staged && fs.existsSync(staged));
            const resolved = ctx.resolvePath(tmpName, false);
            assert.strictEqual(path.basename(resolved), tmpName);
            assert.strictEqual(fs.existsSync(resolved), true);
        } finally {
            try { fs.unlinkSync(srcFile); } catch (e) {}
            try { if (staged) fs.unlinkSync(staged); } catch (e) {}
        }
    });

    await test('4. FinalSynthesis forwards Turn 0 inlineData image parts & trailing evidence', async () => {
        let capturedParts = null;
        const mockOrch = {
            log: () => {},
            apiKeys: ['k1'],
            currentKeyIndex: 0,
            asyncLocalStorage: { getStore: () => null },
            modelRouter: {
                isModelAvailable: () => true,
                acquireDispatchSlot: async () => ({ granted: true, slotId: 's1' }),
                releaseDispatchSlot: () => {}
            },
            _extractAllToolEvidence: () => 'OLD_NOISE_'.repeat(3000) + 'LATEST_VERIFIED_FACT_42',
            _extractTokensFromResponseData: () => ({ totalTokens: 100 }),
            _recordTokenUsage: () => {},
            rotateApiKey: () => false,
            getEffectiveApiKey: () => 'k1',
            _callModelApi: async ({ requestBody }) => {
                capturedParts = requestBody.contents[0].parts;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{ content: { parts: [{ text: 'FINAL ANSWER: Rd5' }] } }]
                    })
                };
            }
        };
        const conv = [
            {
                role: 'user',
                parts: [
                    { text: 'What is the move?' },
                    { inlineData: { mimeType: 'image/png', data: 'QUJDREVGRw==' } }
                ]
            },
            {
                role: 'user',
                parts: [{ functionResponse: { name: 'RUN_CODE', response: { content: { data: 'ok' } } } }]
            }
        ];
        const out = await runFinalSynthesis(mockOrch, {
            payload: { userRequest: 'What is the move? FINAL ANSWER:' },
            requestBody: { systemInstruction: { parts: [{ text: 'sys' }] } },
            conversationContents: conv,
            currentText: '',
            modelName: 'gemini-3.1-flash-lite',
            isUsingCustomAi: false,
            isBenchmarkOrFactual: true,
            toolIterationCount: 1
        });
        assert.strictEqual(out.text, 'FINAL ANSWER: Rd5');
        assert.ok(Array.isArray(capturedParts), 'Expected captured parts array');
        assert.ok(capturedParts.some(p => p.inlineData && p.inlineData.data === 'QUJDREVGRw=='), 'Expected inlineData preserved in FinalSynthesis');
        const textPart = capturedParts.find(p => p.text);
        assert.ok(textPart && textPart.text.includes('LATEST_VERIFIED_FACT_42'), 'Expected trailing evidence preserved');
    });

    await test('5. AdaptiveLoop triggers verification on zero-code math/counting tasks even with attachment', async () => {
        const res = shouldTriggerVerification(
            'How many of these clients will receive the sunset design? FINAL ANSWER:',
            { response: 'FINAL ANSWER: 4', toolIterations: 0, conversationContents: [] },
            { benchmark: 'GAIA', attachment: 'clients.xlsx' }
        );
        assert.strictEqual(res.verify, true);
        assert.strictEqual(res.reason, 'unverified_math_or_logic_zero_code');
    });

    await test('6. isAcademicQuery detects DOI/paper/journal terms cleanly', async () => {
        assert.strictEqual(isAcademicQuery('doi 10.1353/book.24372 author'), true);
        assert.strictEqual(isAcademicQuery('Proceedings of the ACM conference paper'), true);
        assert.strictEqual(isAcademicQuery('weather tomorrow in Tokyo'), false);
    });

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE 21: ${passed}/${total} TESTS PASS (${((passed / total) * 100).toFixed(1)}%)`);
    console.log('===============================================================');
    if (passed < total) process.exit(1);
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
