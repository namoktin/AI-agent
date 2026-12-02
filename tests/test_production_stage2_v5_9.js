/**
 * Suite 20: Production Readiness Tests (FinalSynthesis Fence Sanitizer, Scratchpad ContextCompactor,
 * Search Adapter, Multi-Turn Session Memory, and Modular server.js < 300 lines)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { sanitizeFinalAnswerFormatting } = require('../core/orchestrator/FinalSynthesis');
const { compactConversationWithScratchpad } = require('../core/orchestrator/ContextCompactor');
const { unifiedWebSearch } = require('../services/search_adapter');
const { loadSession, recordTurn, buildSessionPromptContext, clearSession } = require('../services/session_memory');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 20: PRODUCTION ARCHITECTURE (SCRATCHPAD, SESSION, SEARCH, MONOLITH SPLIT)');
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

    await test('1. FinalSynthesis strips ```json markdown fences & unwraps JSON answer cleanly', async () => {
        const s1 = sanitizeFinalAnswerFormatting('Analysis done.\nFINAL ANSWER:\n```json\n{"answer": "3"}\n```');
        assert.strictEqual(s1.endsWith('FINAL ANSWER: 3'), true, `Got: ${s1}`);
        const s2 = sanitizeFinalAnswerFormatting('FINAL ANSWER: ```\n1954\n```');
        assert.strictEqual(s2, 'FINAL ANSWER: 1954', `Got: ${s2}`);
        const s3 = sanitizeFinalAnswerFormatting('FINAL ANSWER: `Rockhopper penguin`');
        assert.strictEqual(s3, 'FINAL ANSWER: Rockhopper penguin', `Got: ${s3}`);
    });

    await test('2. ContextCompactor preserves verbatim verified_facts, URLs, and artifacts with zero synthetic model leak', async () => {
        const turns = [
            { role: 'user', parts: [{ text: 'Analyze report and compute total.' }] },
            { role: 'model', parts: [{ functionCall: { name: 'READ_URL', args: { url: 'https://example.org/data' } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'READ_URL', response: { content: { status: 'ok', summary: 'Read data', data: 'Long page content from https://example.org/data', artifacts: ['output/artifacts/page_1.txt'] } } } }] },
            { role: 'model', parts: [{ functionCall: { name: 'RUN_CODE', args: { code: 'print(42.5)' } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'RUN_CODE', response: { content: { status: 'ok', data: 'TOTAL=42.5', artifacts: [] } } } }] },
            { role: 'model', parts: [{ functionCall: { name: 'WRITE_FILE', args: { path: 'output/report.md' } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'WRITE_FILE', response: { status: 'ok', path: 'output/report.md', data: 'saved' } } }] },
            { role: 'model', parts: [{ text: 'Continuing...' }] },
            { role: 'user', parts: [{ text: 'Next check' }] }
        ];
        const out = compactConversationWithScratchpad(turns, 2);
        assert.strictEqual(out.compacted, true);
        assert.ok(out.verifiedState.verified_facts.some(f => f.includes('TOTAL=42.5')));
        assert.ok(out.verifiedState.artifacts.includes('output/artifacts/page_1.txt'));
        assert.ok(out.verifiedState.artifacts.includes('output/report.md'));
        assert.ok(out.verifiedState.urls.includes('https://example.org/data'));
        // Scratchpad merged cleanly into Turn 0 (user) — ZERO synthetic model acknowledgement turn!
        assert.ok(out.conversationContents[0].parts.some(p => p.text && p.text.includes('VERIFIED_STATE SCRATCHPAD')));
        assert.strictEqual(
            out.conversationContents.some(t => t.role === 'model' && t.parts.some(p => /Đã ghi nhận khối VERIFIED_STATE/.test(p.text || ''))),
            false,
            'Must NOT inject synthetic model turn that can leak as final answer'
        );
    });

    await test('3. Session Memory persists multi-turn history & artifacts by sessionId', async () => {
        const sid = `test_session_${Date.now()}`;
        clearSession(sid);
        recordTurn(sid, {
            userRequest: 'Create report',
            resultText: 'Saved report to output/demo_report.md successfully.',
            artifacts: ['output/demo_report.md'],
            mode: 'adaptive_standard'
        });
        const loaded = loadSession(sid);
        assert.strictEqual(loaded.turns.length, 1);
        assert.ok(loaded.artifacts.includes('output/demo_report.md'));
        const promptCtx = buildSessionPromptContext(sid);
        assert.ok(promptCtx.includes('output/demo_report.md'));
        assert.ok(promptCtx.includes('Create report'));
        clearSession(sid);
    });

    await test('4. Search Adapter gracefully falls back to free search without paid keys', async () => {
        const prevT = process.env.TAVILY_API_KEY;
        const prevS = process.env.SERPER_API_KEY;
        delete process.env.TAVILY_API_KEY;
        delete process.env.SERPER_API_KEY;
        const res = await unifiedWebSearch('Python programming language', { maxResults: 3 });
        if (prevT) process.env.TAVILY_API_KEY = prevT;
        if (prevS) process.env.SERPER_API_KEY = prevS;
        assert.strictEqual(res.success, true, `Expected free search fallback to succeed: ${res.error}`);
        assert.ok(res.results.length > 0);
        assert.ok(['duckduckgo_free', 'wikipedia_opensearch'].includes(res.provider));
    });

    await test('5. Monolith split verified: server.js < 300 lines and all route modules exist', async () => {
        const root = path.resolve(__dirname, '..');
        const serverLines = fs.readFileSync(path.join(root, 'server.js'), 'utf8').split(/\r?\n/).length;
        assert.ok(serverLines < 300, `server.js must be < 300 lines, got ${serverLines}`);
        for (const rel of ['routes/agent.js', 'routes/media.js', 'routes/files.js', 'routes/web.js', 'routes/memory.js', 'routes/tasks.js', 'routes/ai_studio.js', 'services/server_context.js', 'services/llm_client.js', 'services/search_adapter.js', 'services/session_memory.js']) {
            assert.strictEqual(fs.existsSync(path.join(root, rel)), true, `Missing module: ${rel}`);
        }
    });

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE 20: ${passed}/${total} TESTS PASS (${((passed / total) * 100).toFixed(1)}%)`);
    console.log('===============================================================');
    if (passed < total) process.exit(1);
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
