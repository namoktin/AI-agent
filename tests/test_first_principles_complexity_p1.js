/**
 * test_first_principles_complexity_p1.js
 * Unit Test Suite for First-Principles Cognitive Semantic Task Complexity,
 * Dynamic Tool Budgeting, and Anti-Cascade Timeout Protection.
 */

const assert = require('assert');
const { AdaptivePlanner } = require('../agents/AdaptivePlanner');
const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const { StateGraph } = require('../agents/StateGraph');

async function runTests() {
    console.log('===============================================================');
    console.log('🧪 SUITE 18: FIRST-PRINCIPLES TASK COMPLEXITY & DYNAMIC BUDGETING');
    console.log('===============================================================\n');

    const planner = new AdaptivePlanner();
    const orchestrator = new AgentOrchestrator({ defaultModel: 'gemini-flash-lite-latest' });

    // --- TEST 1: Single Point Query (Atomic Lookup) ---
    console.log('--- TEST 1: Atomic Point Query Semantic Analysis ---');
    {
        const q1 = "What is the first name of the only Malko Competition recipient from the 20th Century whose nationality on record is a country that no longer exists?";
        const c1 = AdaptivePlanner.analyzeTaskComplexity(q1);
        assert.strictEqual(c1.category, 'point_query_direct', 'Must classify as point_query_direct');
        assert.strictEqual(c1.isAtomic, true, 'isAtomic must be true');
        assert.strictEqual(c1.toolBudget, 3, 'Point query tool budget must be 3 steps');
        assert.strictEqual(c1.timeoutMs, 90000, 'Point query timeout must be 90s');
        assert.strictEqual(c1.maxRetries, 0, 'Atomic point query must fail-fast with 0 retries on timeout');

        const q2 = "How many more blocks (also denoted as layers) in BERT base encoder than the encoder from Attention is All You Need?";
        const c2 = AdaptivePlanner.analyzeTaskComplexity(q2);
        assert.strictEqual(c2.isAtomic, true);
        assert.strictEqual(c2.toolBudget, 3);
        console.log('  ✅ [PASS] Atomic Point Queries properly budgeted to 3 steps & 90s timeout');
    }

    // --- TEST 2: In-Memory Puzzle & Transformation ---
    console.log('\n--- TEST 2: In-Memory Puzzle & Self-Contained Transformation ---');
    {
        const qPuzzle1 = ".rewsna eht sa 'tfel' drow eht fo etisoppo eht etirw ,ecnetnes siht dnatsrednu uoy fI";
        const cPuzzle1 = AdaptivePlanner.analyzeTaskComplexity(qPuzzle1);
        assert.strictEqual(cPuzzle1.category, 'in_memory_puzzle', 'Must classify as in_memory_puzzle');
        assert.strictEqual(cPuzzle1.toolBudget, 2, 'Puzzles require at most 2 steps');
        assert.strictEqual(cPuzzle1.requiresWebSearch, false, 'In-memory puzzle does not need live web search');
        assert.strictEqual(cPuzzle1.timeoutMs, 60000, 'Puzzle timeout is 60s');

        const qPuzzle2 = "Pull out the sentence in the following 5x7 block of text. Read from left to right.";
        const cPuzzle2 = AdaptivePlanner.analyzeTaskComplexity(qPuzzle2);
        assert.strictEqual(cPuzzle2.category, 'in_memory_puzzle');
        assert.strictEqual(cPuzzle2.toolBudget, 2);
        console.log('  ✅ [PASS] In-Memory Logic Puzzles allocated 2 steps without web search overhead');
    }

    // --- TEST 3: Attachment-Grounding Point Query ---
    console.log('\n--- TEST 3: Attachment-Grounding Point Query ---');
    {
        const qAudio = "tell me the page numbers I'm supposed to go over as a comma-delimited list";
        const cAudio = AdaptivePlanner.analyzeTaskComplexity(qAudio, { attachment: 'Homework.mp3' });
        assert.strictEqual(cAudio.category, 'point_query_attachment');
        assert.strictEqual(cAudio.toolBudget, 4, 'Single attachment point query receives 4 steps');
        assert.strictEqual(cAudio.timeoutMs, 120000, 'Timeout is 120s for attachment inspection');
        console.log('  ✅ [PASS] Attachment-based Point Queries receive 4 steps & 120s budget');
    }

    // --- TEST 4: Exhaustive Aggregate & Complex Archive ---
    console.log('\n--- TEST 4: Exhaustive Aggregate & Multi-Entity Search ---');
    {
        const qExhaustive = "For each of the member countries in the trade bloc, rank all exports and calculate the average.";
        const cExhaustive = AdaptivePlanner.analyzeTaskComplexity(qExhaustive);
        assert.strictEqual(cExhaustive.category, 'iterative_aggregate');
        assert.strictEqual(cExhaustive.toolBudget, 8, 'Exhaustive queries receive 8 steps');
        assert.strictEqual(cExhaustive.timeoutMs, 240000, 'Exhaustive queries receive 240s');

        const qArchive = "Inspect the compressed data and extract matching records";
        const cArchive = AdaptivePlanner.analyzeTaskComplexity(qArchive, { attachment: 'dataset.zip' });
        assert.strictEqual(cArchive.category, 'iterative_aggregate');
        assert.strictEqual(cArchive.toolBudget, 8);
        console.log('  ✅ [PASS] Exhaustive multi-entity pipelines calibrated to 8 steps & 240s');
    }

    // --- TEST 5: Orchestrator _determineToolBudget Dynamic Integration ---
    console.log('\n--- TEST 5: Orchestrator Dynamic Tool Budget Resolution ---');
    {
        // 1. Explicit override in payload is respected
        const bExplicit = orchestrator._determineToolBudget('developer', { maxToolIterations: 7 });
        assert.strictEqual(bExplicit, 7, 'Must respect explicit payload override');

        // 2. Point query dynamically resolves to 3
        const bPoint = orchestrator._determineToolBudget('developer', {}, 'What is the capital of France?');
        assert.strictEqual(bPoint, 3, 'Direct point query dynamically receives 3 steps');

        // 3. Riddle dynamically resolves to 2
        const bRiddle = orchestrator._determineToolBudget('developer', {}, '.rewsna eht sa tfel');
        assert.strictEqual(bRiddle, 2, 'Riddle dynamically receives 2 steps');

        // 4. Broad automation task receives 10
        const bBroad = orchestrator._determineToolBudget('developer', {}, 'Viết script python cào dữ liệu và chạy test kiểm thử');
        assert.strictEqual(bBroad, 10, 'Broad automation task receives 10 steps');
        console.log('  ✅ [PASS] AgentOrchestrator resolves tool budgets dynamically from first principles');
    }

    // --- TEST 6: StateGraph Fail-Fast on Timeout ---
    console.log('\n--- TEST 6: StateGraph Fail-Fast on Node Timeout ---');
    {
        const graph = new StateGraph({ graphId: 'timeout_test' });
        let executionAttempts = 0;

        graph.addNode({
            id: 'T_SLOW',
            timeoutMs: 50, // Short timeout for unit test
            maxRetries: 2,
            action: async (node, state, g, ctx) => {
                executionAttempts++;
                // Simulate slow unresponsive operation exceeding timeout
                await new Promise(r => setTimeout(r, 200));
                return { success: true };
            }
        });

        const res = await graph.run();
        assert.strictEqual(res.status, 'FAILED', 'Graph must report FAILED');
        assert.strictEqual(executionAttempts, 1, 'Node must NOT retry on timeout (Fail-Fast: exactly 1 attempt)');
        assert.ok(graph.executionLog.some(l => l.includes('timed out')), 'Execution log must record timeout');
        console.log('  ✅ [PASS] StateGraph fails fast on timeout without cascading retries');
    }

    console.log('\n===============================================================');
    console.log('🏁 TẤT CẢ 6/6 BÀI TEST FIRST-PRINCIPLES COMPLEXITY ĐỀU ĐẠT (100%)');
    console.log('===============================================================\n');
}

runTests().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});

