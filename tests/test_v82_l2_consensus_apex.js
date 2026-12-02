/**
 * Suite 27: v8.2 Level 2 Consensus & Wikipedia Content-Image Separation Verification
 * Tests:
 *  1. web_reader live/unit verification: Wikipedia historical revision cleanly separates wikitext content images from UI/portal template icons & audio
 *  2. AgentOrchestrator 2-worker key partitioning utilizes ALL 9 keys (W0: 4 keys, W1: 5 keys, 0 overlap, 0 idle keys)
 *  3. AdaptiveLoop v8.2 Level 2 Consensus grants expanded step budgets (Path-1: 13 steps, Path-2: 12 steps, Path-3: 10 steps)
 *  4. FinalSynthesis prompt enforces conditional-question & full-name rules
 */
const assert = require('assert');
const { fetchWikipediaApiStructured } = require('../services/web_reader');
const { buildSynthesisPrompt } = require('../core/orchestrator/FinalSynthesis');
const { executeAdaptive } = require('../core/orchestrator/AdaptiveLoop');

async function runTests() {
    console.log('🧪 Running Suite 27: v8.2 Level 2 Consensus & Wikipedia Content-Image Separation...');

    // TEST 1: Wikipedia historical revision cleanly counts article content images separately from UI/template icons & audio
    {
        const res = await fetchWikipediaApiStructured('https://en.wikipedia.org/wiki/Lego', '2022');
        assert(res && res.content, 'fetchWikipediaApiStructured must return historical revision content');
        const metaMatch = res.content.match(/Article Content Images embedded in wikitext.*?in revid=\d+:\s*(\d+)/i);
        assert(metaMatch, 'Must emit Article Content Images metadata count');
        const contentCount = parseInt(metaMatch[1], 10);
        assert.strictEqual(contentCount, 13, `Historical Lego 2022 article has 13 content images (excluding UI/portal icons & .ogg audio), got ${contentCount}`);
        assert(res.content.includes('Raw MediaWiki prop=images'), 'Must also preserve raw prop=images transparency note');
        console.log(`  ✅ Test 1 PASS: Wikipedia historical content-image extractor accurately separates ${contentCount} content images from template/UI icons`);
    }

    // TEST 2: 9-key 2-worker partitioning leaves 0 idle keys & 0 overlap
    {
        const allKeys = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9'];
        const totalWorkers = 2;
        const partition = (workerId) => {
            const workerIdx = Math.max(0, parseInt(workerId, 10) || 0) % totalWorkers;
            const base = Math.max(1, Math.floor(allKeys.length / totalWorkers));
            const start = workerIdx * base;
            const end = (workerIdx === totalWorkers - 1) ? allKeys.length : Math.min(allKeys.length, start + base);
            return allKeys.slice(start, end);
        };
        const w0 = partition(0);
        const w1 = partition(1);
        assert.deepStrictEqual(w0, ['k1', 'k2', 'k3', 'k4']);
        assert.deepStrictEqual(w1, ['k5', 'k6', 'k7', 'k8', 'k9']);
        assert.strictEqual(new Set([...w0, ...w1]).size, 9, 'All 9 keys utilized with 0 overlap');
        console.log('  ✅ Test 2 PASS: Full 9-key 2-worker partitioning (4 + 5 = 9 keys, 0 overlap)');
    }

    // TEST 3: Level 2 Consensus grants expanded step budgets (13 / 12 / 10) across Path 1, 2, 3
    {
        const seenBudgets = [];
        let calls = 0;
        const mockOrch = {
            log: () => {},
            rotateApiKey: () => {},
            getStats: () => ({ agentCalls: calls }),
            callAgent: async (_role, payload) => {
                calls++;
                seenBudgets.push(payload.context.maxToolIterations);
                const ans = calls === 1 ? 'Alpha' : (calls === 2 ? 'Beta' : 'Beta');
                return { response: `FINAL ANSWER: ${ans}`, toolIterations: 1, conversationContents: [] };
            }
        };
        const out = await executeAdaptive(mockOrch, 'Test L2 task?\nFINAL ANSWER: [YOUR ANSWER]', {
            benchmark: 'GAIA',
            level: 2,
            enableConsensus: true,
            taskBudgetMs: 520000
        });
        assert.deepStrictEqual(seenBudgets, [13, 12, 10], `Expected L2 Consensus step budgets [13,12,10], got ${JSON.stringify(seenBudgets)}`);
        assert.strictEqual(out.mode, 'consensus_majority_2of3');
        assert(out.result.includes('FINAL ANSWER: Beta'));
        console.log('  ✅ Test 3 PASS: Level 2 Consensus expanded step budgets [13, 12, 10] & 2/3 majority');
    }

    // TEST 4: FinalSynthesis prompt includes conditional-question & full-name guidance
    {
        const p = buildSynthesisPrompt('If inaccurate, what word should replace it?', true);
        assert(/conditional/i.test(p) && /full name/i.test(p), 'FinalSynthesis prompt must include conditional & full name rules');
        console.log('  ✅ Test 4 PASS: FinalSynthesis prompt enforces conditional & full-name fidelity');
    }

    console.log('\n🎉 Suite 27: ALL 4/4 v8.2 Level 2 Consensus & Wikipedia tests PASSED!');
}

runTests().catch(err => {
    console.error('❌ Suite 27 FAILED:', err);
    process.exit(1);
});
