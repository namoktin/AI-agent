/**
 * Suite 19: Stage 1 + Stage 2 Verification (AdaptiveLoop, HITL ToolRegistry, ARIA Snapshot, WebReader, Async Verifier)
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { ToolExecutor } = require('../agents/ToolExecutor');
const { IndependentVerifier } = require('../agents/IndependentVerifier');
const { shouldTriggerVerification, executeAdaptive } = require('../core/orchestrator/AdaptiveLoop');
const { compactAccessibilityTree } = require('../utils/browserActions');
const { preserveStructureHtmlToText } = require('../services/web_reader');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 19: ADAPTIVE LOOP, HITL SAFETY GATE & $0 WEB ENGINE');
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

    await test('1. HITL ToolRegistry blocks SEND_EMAIL, DELETE_FILE, and out-of-workspace WRITE_FILE', async () => {
        const exec = new ToolExecutor('http://127.0.0.1:3000');
        assert.strictEqual(exec.checkApprovalRequired('SEND_EMAIL', { to: 'a@b.com' }, {}).requiresApproval, true);
        assert.strictEqual(exec.checkApprovalRequired('DELETE_FILE', { path: 'x.txt' }, {}).requiresApproval, true);
        assert.strictEqual(exec.checkApprovalRequired('WRITE_FILE', { path: 'C:\\Windows\\Temp\\evil.txt' }, {}).requiresApproval, true);
        assert.strictEqual(exec.checkApprovalRequired('BROWSE_WEB', { actions: [{ type: 'submit', selector: '#pay' }] }, {}).requiresApproval, true);
        // Safe read tool passes
        assert.strictEqual(exec.checkApprovalRequired('READ_FILE', { path: 'README.md' }, {}).requiresApproval, false);
        // Benchmark or explicit approvedTools bypasses
        assert.strictEqual(exec.checkApprovalRequired('DELETE_FILE', { path: 'x.txt' }, { benchmark: 'GAIA' }).requiresApproval, false);
        assert.strictEqual(exec.checkApprovalRequired('SEND_EMAIL', { to: 'a@b.com' }, { approvedTools: ['SEND_EMAIL'] }).requiresApproval, false);
    });

    await test('2. ToolExecutor.executeSingleTool returns WAITING_APPROVAL envelope on unapproved SEND_EMAIL', async () => {
        const exec = new ToolExecutor('http://127.0.0.1:3000');
        const res = await exec.executeSingleTool({ name: 'SEND_EMAIL', args: { to: 'boss@corp.com' } }, {});
        assert.strictEqual(res.status, 'waiting_approval');
        assert.strictEqual(res.requiresApproval, true);
    });

    await test('3. AdaptiveLoop shouldTriggerVerification catches Python IndexError & Insufficient Info', async () => {
        const c1 = shouldTriggerVerification('Solve riddle. FINAL ANSWER:', { response: 'IndexError: pop index out of range\nFINAL ANSWER: Insufficient information', toolIterations: 1 }, { benchmark: 'GAIA' });
        assert.strictEqual(c1.verify, true);

        const c2 = shouldTriggerVerification('Calculate probability of winning. FINAL ANSWER:', { response: 'FINAL ANSWER: 24000', toolIterations: 0, conversationContents: [] }, { benchmark: 'GAIA' });
        assert.strictEqual(c2.verify, true);
        assert.strictEqual(c2.reason, 'unverified_math_or_logic_zero_code');

        const c3 = shouldTriggerVerification('What is the capital of France? FINAL ANSWER:', { response: 'Paris.\nFINAL ANSWER: Paris', toolIterations: 1, conversationContents: [] }, { benchmark: 'GAIA' });
        assert.strictEqual(c3.verify, false);
    });

    await test('4. AdaptiveLoop runs Standard Mode (1 agent) and auto-repairs via Verification Mode on crash', async () => {
        let calls = 0;
        const mockOrch = {
            log: () => {},
            getStats: () => ({ agentCallsCount: calls, totalTokens: 500, averageLatency: 100 }),
            callAgent: async () => {
                calls++;
                if (calls === 1) {
                    return { success: true, response: 'Traceback IndexError: pop index out of range\nFINAL ANSWER: Insufficient information', toolIterations: 1, conversationContents: [] };
                }
                return { success: true, response: 'Fixed script output: 3\nFINAL ANSWER: 3', toolIterations: 1, conversationContents: [] };
            }
        };
        const out = await executeAdaptive(mockOrch, 'Pick That Ping-Pong riddle. FINAL ANSWER:', { taskId: 't_ec09', benchmark: 'GAIA' }, null);
        assert.strictEqual(calls, 2);
        assert.strictEqual(out.mode, 'adaptive_verified');
        assert.ok(out.result.includes('FINAL ANSWER: 3'));
    });

    await test('5. Compact ARIA Accessibility Tree numbers interactive elements [#1], [#2]', async () => {
        const mockTree = {
            role: 'RootWebArea',
            name: 'Wikipedia',
            children: [
                { role: 'heading', name: 'Article Title', level: 1 },
                { role: 'link', name: 'View history', url: '/w/index.php?action=history' },
                { role: 'searchbox', name: 'Search Wikipedia' }
            ]
        };
        const snap = compactAccessibilityTree(mockTree);
        assert.ok(snap.includes('[#1] link "View history"'), `Expected [#1] link, got: ${snap}`);
        assert.ok(snap.includes('[#2] searchbox "Search Wikipedia"'), `Expected [#2] searchbox, got: ${snap}`);
    });

    await test('6. WebReader preserves poem stanza breaks & IndependentVerifier runs async without execSync', async () => {
        const html = '<div class="stanza"><p>Line 1<br>Line 2</p></div><div class="stanza"><p>  Indented stanza 2</p></div>';
        const txt = preserveStructureHtmlToText(html);
        assert.ok(txt.includes('Line 1\nLine 2\n\n'), `Expected stanza newline break, got: ${JSON.stringify(txt)}`);

        const verifier = new IndependentVerifier(path.resolve(__dirname, '..'));
        const jsCheck = await verifier.verifyPhysicalFileAsync(path.join(__dirname, '..', 'services', 'web_reader.js'));
        assert.strictEqual(jsCheck.passed, true, `Expected async JS syntax check pass: ${jsCheck.details}`);
        const verifierSrc = fs.readFileSync(path.join(__dirname, '..', 'agents', 'IndependentVerifier.js'), 'utf8');
        assert.strictEqual(/\bexecSync\s*\(/.test(verifierSrc), false, 'IndependentVerifier.js must contain ZERO execSync() calls');
    });

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE 19: ${passed}/${total} TESTS PASS (${((passed / total) * 100).toFixed(1)}%)`);
    console.log('===============================================================');
    if (passed < total) process.exit(1);
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
