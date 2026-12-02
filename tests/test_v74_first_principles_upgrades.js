/**
 * Suite 22: v7.4 First-Principles Core Architecture Upgrades Verification
 * Verifies:
 *  1. Bing redirect URL decoding & Clinical/Academic search intent detectors (search_adapter.js)
 *  2. ModelRouter v7.4 strong reasoning defaults (3.5-flash / 3.6-flash) & HTTP 503 fast model-wide pivot
 *  3. ToolExecutor focusedAnalytical mode cuts schema overhead & excludes side-effect/social/demo MCP tools
 *  4. AdaptiveLoop v7.4 constraint auditors (abbreviation ban, ALL-CAPS unsegmented sentence, dummy code leak, zero-code puzzle)
 *  5. FinalSynthesis v7.4 constraint prompt & SMART_FALLBACKS Tier-1 pivot on HTTP 503
 *  6. universal_spreadsheet_engine.py resolves Excel theme/RGB colors accurately via excel_color_helper & emits color_summary (no hardcoded BFS hijack)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ModelRouter } = require('../agents/ModelRouter');
const { ToolExecutor } = require('../agents/ToolExecutor');
const { shouldTriggerVerification, looksLikeCodeLeak } = require('../core/orchestrator/AdaptiveLoop');
const { buildSynthesisPrompt, runFinalSynthesis } = require('../core/orchestrator/FinalSynthesis');
const { isClinicalQuery, decodeBingRedirectUrl, searchSemanticScholarFree, searchClinicalTrialsFree, searchArxivFree } = require('../services/search_adapter');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 22: v7.4 FIRST-PRINCIPLES CORE ARCHITECTURE UPGRADES');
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

    await test('1. search_adapter decodes Bing /ck/a base64 redirects & exports $0 scientific APIs', async () => {
        const target = 'https://girlswhocode.com/about-us';
        const b64 = Buffer.from(target, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const bingRedirect = `https://www.bing.com/ck/a?!&&p=abc&u=a1${b64}&ntb=1`;
        assert.strictEqual(decodeBingRedirectUrl(bingRedirect), target);
        assert.strictEqual(decodeBingRedirectUrl('https://example.org/plain'), 'https://example.org/plain');

        assert.strictEqual(isClinicalQuery('NIH clinical trial NCT03411733 acne vulgaris enrollment'), true);
        assert.strictEqual(isClinicalQuery('capital of France'), false);

        assert.strictEqual(typeof searchSemanticScholarFree, 'function');
        assert.strictEqual(typeof searchClinicalTrialsFree, 'function');
        assert.strictEqual(typeof searchArxivFree, 'function');
    });

    await test('2. ModelRouter v7.4 defaults to strong flash models & fast-pivots model-wide on HTTP 503', async () => {
        const prevModel = process.env.GEMINI_MODEL;
        const prevFast = process.env.GEMINI_MODEL_FAST;
        const prevStd = process.env.GEMINI_MODEL_STANDARD;
        const prevHeavy = process.env.GEMINI_MODEL_HEAVY;
        delete process.env.GEMINI_MODEL;
        delete process.env.GEMINI_MODEL_FAST;
        delete process.env.GEMINI_MODEL_STANDARD;
        delete process.env.GEMINI_MODEL_HEAVY;
        try {
            const router = new ModelRouter();
            assert.strictEqual(router.defaultModel, 'gemini-3.5-flash');
            assert.strictEqual(router.registry.REASONING, 'gemini-3.6-flash');
            assert.strictEqual(router.registry.FAST, 'gemini-3.5-flash-lite');
            assert.ok(router.registry.FALLBACK_POOL.includes('gemini-3.5-flash'));
            assert.ok(router.registry.FALLBACK_POOL.includes('gemini-3.6-flash'));

            // Simulate HTTP 503 on gemini-3.5-flash via Key A -> must mark model unavailable model-wide immediately
            router.recordQuotaError('gemini-3.5-flash', 503, 'Model overloaded', 'key_alpha_1111');
            assert.strictEqual(router.isModelAvailable('gemini-3.5-flash', 'key_beta_2222'), false, '503 must cool down model globally across keys');
            const nextModel = router.getFallbackModel('gemini-3.5-flash', 1, 'key_beta_2222');
            assert.strictEqual(nextModel, 'gemini-3.6-flash', 'Must pivot straight to healthy gemini-3.6-flash');
        } finally {
            if (prevModel !== undefined) process.env.GEMINI_MODEL = prevModel;
            if (prevFast !== undefined) process.env.GEMINI_MODEL_FAST = prevFast;
            if (prevStd !== undefined) process.env.GEMINI_MODEL_STANDARD = prevStd;
            if (prevHeavy !== undefined) process.env.GEMINI_MODEL_HEAVY = prevHeavy;
        }
    });

    await test('3. ToolExecutor focusedAnalytical mode reduces schema size & excludes unrelated/MCP tools', async () => {
        const exec = new ToolExecutor('http://127.0.0.1:3000');
        const fullDefs = exec.getToolDefinitions();
        const focusedDefs = exec.getToolDefinitions({ focusedAnalytical: true });

        assert.ok(fullDefs.length > focusedDefs.length, 'Focused toolset must have fewer tools than full toolset');
        const focusedNames = new Set(focusedDefs.map(t => t.name));
        assert.ok(focusedNames.has('WEB_SEARCH'));
        assert.ok(focusedNames.has('ACADEMIC_SEARCH'));
        assert.ok(focusedNames.has('READ_URL'));
        assert.ok(focusedNames.has('RUN_CODE'));
        assert.ok(focusedNames.has('INSPECT_SPREADSHEET'));
        assert.ok(focusedNames.has('ANALYZE_IMAGE'));

        // Excluded unrelated / side-effect / demo tools
        assert.strictEqual(focusedNames.has('SEND_EMAIL'), false);
        assert.strictEqual(focusedNames.has('DELETE_FILE'), false);
        assert.strictEqual(focusedNames.has('DOWNLOAD_VIDEO'), false);
        assert.strictEqual(focusedNames.has('SCRAPE_SOCIAL_MEDIA'), false);
        assert.strictEqual(focusedNames.has('REQUEST_CREDENTIALS'), false);
        assert.strictEqual(focusedNames.has('SAVE_EXPERIENCE'), false);

        const fullBytes = JSON.stringify(fullDefs).length;
        const focusedBytes = JSON.stringify(focusedDefs).length;
        assert.ok(focusedBytes < fullBytes * 0.6, `Expected >40% schema byte reduction (${focusedBytes} vs ${fullBytes})`);
    });

    await test('4. AdaptiveLoop catches abbreviation ban, unsegmented sentence, dummy code & zero-code logic puzzles', async () => {
        // 4a. Abbreviation ban violation
        const abbrCheck = shouldTriggerVerification(
            'What city is the museum located in? Provide your answer without abbreviations. FINAL ANSWER:',
            { response: 'FINAL ANSWER: St. Petersburg', toolIterations: 2, conversationContents: [] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(abbrCheck.verify, true);
        assert.strictEqual(abbrCheck.reason, 'constraint_violation_abbreviation');

        // 4b. Unabbreviated clean answer should NOT re-trigger
        const cleanAbbrCheck = shouldTriggerVerification(
            'What city is the museum located in? Provide your answer without abbreviations. FINAL ANSWER:',
            { response: 'FINAL ANSWER: Saint Petersburg', toolIterations: 2, conversationContents: [] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(cleanAbbrCheck.verify, false);

        // 4c. ALL-CAPS unsegmented sentence extraction violation
        const sentCheck = shouldTriggerVerification(
            'Pull out the sentence hidden in the grid of letters. FINAL ANSWER:',
            { response: 'FINAL ANSWER: THESE AGULL GLIDE DPEAC EFULL YTOMY CHAIR', toolIterations: 1, conversationContents: [] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(sentCheck.verify, true);
        assert.strictEqual(sentCheck.reason, 'constraint_violation_unsegmented_sentence');

        // 4d. Dummy verification script without FINAL ANSWER
        assert.strictEqual(looksLikeCodeLeak('print("Running verification script...")'), true);

        // 4e. Constraint/assignment puzzle solved without RUN_CODE
        const puzzleCheck = shouldTriggerVerification(
            'In the Secret Santa exchange described in the file, who is assigned to Bob? FINAL ANSWER:',
            { response: 'FINAL ANSWER: Alex', toolIterations: 1, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'INSPECT_DOCUMENT', response: {} } }] }] },
            { benchmark: 'GAIA' }
        );
        assert.strictEqual(puzzleCheck.verify, true);
        assert.strictEqual(puzzleCheck.reason, 'unverified_constraint_or_spatial_puzzle_zero_code');
    });

    await test('5. FinalSynthesis constraint prompt & Tier-1 503 fast-pivot across SMART_FALLBACKS', async () => {
        const prompt = buildSynthesisPrompt('Give city without abbreviations', true);
        assert.ok(/without abbreviations/i.test(prompt), 'Synthesis prompt must include abbreviation expansion audit');
        assert.ok(/FINAL ANSWER: \[YOUR ANSWER\]/.test(prompt));

        const triedModels = [];
        const mr = new ModelRouter();
        const mockOrch = {
            log: () => {},
            apiKeys: ['k1', 'k2'],
            currentKeyIndex: 0,
            asyncLocalStorage: { getStore: () => null },
            modelRouter: mr,
            _extractAllToolEvidence: () => 'Verified city: Saint Petersburg',
            _extractTokensFromResponseData: () => ({ totalTokens: 80 }),
            _recordTokenUsage: () => {},
            rotateApiKey: () => false,
            getEffectiveApiKey: () => 'k1',
            _callModelApi: async ({ modelName }) => {
                triedModels.push(modelName);
                if (modelName === 'gemini-3.6-flash') {
                    return { ok: false, status: 503, clone: () => ({ text: async () => 'Overloaded' }) };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{ content: { parts: [{ text: 'FINAL ANSWER: Saint Petersburg' }] } }]
                    })
                };
            }
        };

        const out = await runFinalSynthesis(mockOrch, {
            payload: { userRequest: 'City without abbreviations? FINAL ANSWER:' },
            requestBody: { systemInstruction: { parts: [{ text: 'sys' }] } },
            conversationContents: [{ role: 'user', parts: [{ text: 'City?' }] }],
            currentText: '',
            modelName: 'gemini-3.5-flash',
            isUsingCustomAi: false,
            isBenchmarkOrFactual: true,
            toolIterationCount: 1
        });
        assert.strictEqual(out.text, 'FINAL ANSWER: Saint Petersburg');
        assert.strictEqual(triedModels[0], 'gemini-3.6-flash');
        assert.strictEqual(triedModels[1], 'gemini-3.5-flash', 'Must immediately pivot from 503 3.6-flash to 3.5-flash without looping keys');
    });

    await test('6. universal_spreadsheet_engine.py resolves RGB/styled hex colors & emits color_summary cleanly', async () => {
        const rootDir = path.resolve(__dirname, '..');
        const tmpXlsx = path.join(rootDir, 'output', `v74_color_test_${Date.now()}.xlsx`);
        fs.mkdirSync(path.dirname(tmpXlsx), { recursive: true });
        try {
            execFileSync('python', [
                '-c',
                [
                    'import openpyxl',
                    'from openpyxl.styles import PatternFill',
                    'wb = openpyxl.Workbook()',
                    'ws = wb.active',
                    'ws["A1"] = "START"',
                    'ws["A1"].fill = PatternFill(start_color="FFF478A7", end_color="FFF478A7", fill_type="solid")',
                    'ws["B1"] = "END"',
                    'ws["B1"].fill = PatternFill(start_color="FF92D050", end_color="FF92D050", fill_type="solid")',
                    `wb.save(r"${tmpXlsx}")`
                ].join('\n')
            ], { encoding: 'utf8', timeout: 15000 });

            const enginePath = path.join(rootDir, 'utils', 'universal_spreadsheet_engine.py');
            const summaryOut = execFileSync('python', [enginePath, '--file', tmpXlsx, '--action', 'summary'], { encoding: 'utf8', timeout: 15000 });
            const parsed = JSON.parse(summaryOut);
            assert.strictEqual(parsed.success, true);
            assert.strictEqual(parsed.maze_solution, undefined, 'Summary must NOT auto-run hardcoded 1-step BFS maze_solution');
            assert.ok(Array.isArray(parsed.color_summary) && parsed.color_summary.length >= 2, 'Summary must provide color_summary');
            const hexes = parsed.color_summary.map(c => c.hex);
            assert.ok(hexes.includes('F478A7'), `Expected resolved hex F478A7 in ${JSON.stringify(hexes)}`);
            assert.ok(hexes.includes('92D050'), `Expected resolved hex 92D050 in ${JSON.stringify(hexes)}`);
        } finally {
            try { if (fs.existsSync(tmpXlsx)) fs.unlinkSync(tmpXlsx); } catch (e) {}
        }
    });

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE 22: ${passed}/${total} TESTS PASS (${((passed / total) * 100).toFixed(1)}%)`);
    console.log('===============================================================');
    if (passed < total) process.exit(1);
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
