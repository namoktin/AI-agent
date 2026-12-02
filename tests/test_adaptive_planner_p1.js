const assert = require('assert');
const { AdaptivePlanner } = require('../agents/AdaptivePlanner');

async function runTestSuite() {
    console.log('===============================================================');
    console.log('🧪 P1 SUITE: ADAPTIVE PLANNER & BOUNDED REPLANNING (P1)');
    console.log('===============================================================');

    const planner = new AdaptivePlanner();
    let passed = 0;
    let total = 0;

    // Test 1: Bounded replanning stops when budget exceeded
    {
        total++;
        console.log('\n--- TEST 1: Bounded Replanning Budget ---');
        const plan = {
            tasks: [{ id: 'T001', description: 'Fetch data' }],
            replanCount: 3,
            maxReplans: 3
        };
        const replanned = planner.replan({ id: 'T001' }, 'Persistent API failure', plan, 'Fetch data');
        assert.strictEqual(replanned.halted, true, 'Must halt when replanCount >= maxReplans');
        assert.strictEqual(replanned.replanExhausted, true, 'Must flag replanExhausted');
        console.log('  ✅ [PASS] Replanning bounded and halted at max budget (3/3)');
        passed++;
    }

    // Test 2: Error-Specific Matrix - Tool Not Found
    {
        total++;
        console.log('\n--- TEST 2: Error Matrix - Tool Not Found ---');
        const plan = {
            tasks: [{ id: 'T001', description: 'Run custom tool' }],
            replanCount: 0,
            maxReplans: 3
        };
        const replanned = planner.replan({ id: 'T001' }, 'Error: tool not found (phantom_tool_404)', plan, 'Run custom tool');
        assert.strictEqual(replanned.lastReplanCategory, 'TOOL_NOT_FOUND');
        assert.strictEqual(replanned.tasks[0].fallbackStrategy, 'isolated_script_fallback');
        console.log(`  ✅ [PASS] Tool not found diagnosed as ${replanned.lastReplanCategory} with strategy ${replanned.tasks[0].fallbackStrategy}`);
        passed++;
    }

    // Test 3: Error-Specific Matrix - Invalid Input Data (Unrecoverable)
    {
        total++;
        console.log('\n--- TEST 3: Error Matrix - Invalid Input Data (Unrecoverable) ---');
        const plan = {
            tasks: [{ id: 'T001', description: 'Parse matrix' }],
            replanCount: 0,
            maxReplans: 3
        };
        const replanned = planner.replan({ id: 'T001' }, 'Fatal: Invalid input data format', plan, 'Parse matrix');
        assert.strictEqual(replanned.halted, true, 'Must halt on invalid input data');
        assert.strictEqual(replanned.diagnosticCategory, 'INVALID_INPUT_DATA');
        console.log('  ✅ [PASS] Invalid input data halted cleanly without useless retries');
        passed++;
    }

    // Test 4: Error-Specific Matrix - Permission Denied
    {
        total++;
        console.log('\n--- TEST 4: Error Matrix - Permission Denied ---');
        const plan = {
            tasks: [{ id: 'T001', description: 'Access private vault' }],
            replanCount: 0,
            maxReplans: 3
        };
        const replanned = planner.replan({ id: 'T001' }, 'HTTP 403 Forbidden: Permission denied', plan, 'Access private vault');
        assert.strictEqual(replanned.lastReplanCategory, 'PERMISSION_DENIED');
        assert.strictEqual(replanned.tasks[0].fallbackStrategy, 'request_credentials_or_approval');
        console.log(`  ✅ [PASS] Permission denied diagnosed as ${replanned.lastReplanCategory}`);
        passed++;
    }

    // Test 5: Preserve completed steps (Do not re-run completed steps)
    {
        total++;
        console.log('\n--- TEST 5: Preserve Completed Steps ---');
        const plan = {
            tasks: [
                { id: 'T001', description: 'Step 1: Download PDF', completed: true },
                { id: 'T002', description: 'Step 2: Parse PDF tables' },
                { id: 'T003', description: 'Step 3: Calculate sum', dependencies: ['T002'] }
            ],
            completedTaskOutputs: { 'T001': { file: 'doc.pdf', size: 1024 } },
            replanCount: 0,
            maxReplans: 3
        };
        const replanned = planner.replan({ id: 'T002' }, 'Syntax error in PDF parser script', plan, 'Process PDF');
        // Completed task T001 must NOT be in tasks!
        const hasT001 = replanned.tasks.some(t => t.id === 'T001');
        assert.strictEqual(hasT001, false, 'Completed step T001 must not be re-run');
        assert.strictEqual(replanned.completedTaskOutputs['T001'].file, 'doc.pdf', 'Completed outputs must be preserved');
        console.log('  ✅ [PASS] Completed steps preserved and excluded from re-execution');
        passed++;
    }

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE P1 ADAPTIVE PLANNER: ${passed}/${total} TESTS PASS (100%)`);
    console.log('===============================================================');
}

runTestSuite().catch(err => {
    console.error('❌ Test failed with error:', err);
    process.exit(1);
});
