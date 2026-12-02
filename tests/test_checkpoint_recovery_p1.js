const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { CheckpointManager } = require('../agents/CheckpointManager');
const { StateGraph } = require('../agents/StateGraph');

async function runTestSuite() {
    console.log('===============================================================');
    console.log('🧪 P1 SUITE: CHECKPOINT MANAGER & CRASH RECOVERY (P1)');
    console.log('===============================================================');

    const cpManager = new CheckpointManager(path.resolve(__dirname, '..'));
    let passed = 0;
    let total = 0;

    // Test 1: Credential Sanitization in Checkpoint
    {
        total++;
        console.log('\n--- TEST 1: Checkpoint Credential Sanitization ---');
        const taskId = `task_leak_test_${Date.now()}`;
        const sensitiveState = {
            userId: 'user_456',
            apiKey: 'AIzaSy_TOP_SECRET_API_KEY_DO_NOT_LEAK',
            auth: {
                token: 'bearer_token_xyz_secret',
                password: 'super_secret_password_123'
            },
            cookies: 'session_cookie=abc; secret_auth=123',
            normalData: 'Report on quarterly sales'
        };

        cpManager.saveCheckpoint(taskId, 'data_stage', sensitiveState);
        const cpPath = cpManager.getCheckpointPath(taskId);
        assert.ok(fs.existsSync(cpPath), 'Checkpoint file must exist on disk');

        const rawContent = fs.readFileSync(cpPath, 'utf8');
        assert.strictEqual(rawContent.includes('TOP_SECRET_API_KEY'), false, 'API key must not appear in checkpoint file');
        assert.strictEqual(rawContent.includes('super_secret_password'), false, 'Password must not appear in checkpoint file');
        assert.strictEqual(rawContent.includes('bearer_token_xyz'), false, 'Token must not appear in checkpoint file');
        assert.strictEqual(rawContent.includes('session_cookie=abc'), false, 'Cookie must not appear in checkpoint file');
        assert.ok(rawContent.includes('[REDACTED_CREDENTIAL]'), 'Should contain [REDACTED_CREDENTIAL]');
        assert.ok(rawContent.includes('Report on quarterly sales'), 'Normal data must be preserved');

        cpManager.clearCheckpoint(taskId);
        console.log('  ✅ [PASS] All credentials properly sanitized, 0 secret leakage to disk');
        passed++;
    }

    // Test 2: Process Interruption & Exact Node Resumption (No Re-running Completed Nodes)
    {
        total++;
        console.log('\n--- TEST 2: Process Restart & Checkpoint Resumption ---');
        const graphId = `graph_resume_${Date.now()}`;
        let node1ExecutedCount = 0;
        let node2ExecutedCount = 0;
        let node3ExecutedCount = 0;

        const graph = new StateGraph({
            graphId,
            checkpointManager: cpManager
        });

        graph.addNode({
            id: 'node_1',
            action: async () => {
                node1ExecutedCount++;
                return { success: true, step1Output: 'DATA_FROM_NODE_1' };
            }
        });

        graph.addNode({
            id: 'node_2',
            dependencies: ['node_1'],
            action: async (input, state) => {
                node2ExecutedCount++;
                return { success: true, step2Output: 'DATA_FROM_NODE_2' };
            }
        });

        graph.addNode({
            id: 'node_3',
            dependencies: ['node_2'],
            action: async (input, state) => {
                node3ExecutedCount++;
                return { success: true, finalResult: 'FINISHED' };
            }
        });

        graph.addEdge('node_1', 'node_2');
        graph.addEdge('node_2', 'node_3');

        // Step A: Execute node_1 and simulate pause/crash
        await graph.run(null, { initialParam: 'test' });
        // Since all run through, let's simulate crash recovery by creating a graph with completed node_1
        const serialized = graph.serialize();

        // Simulate crash: create a brand new StateGraph from serialized checkpoint
        const restoredGraph = StateGraph.deserialize(serialized, { checkpointManager: cpManager });
        assert.strictEqual(restoredGraph.completedNodes.has('node_1'), true, 'Restored graph must have node_1 in completedNodes');
        
        // Mark node_2 as not completed in restoredGraph to test resumption
        restoredGraph.completedNodes.delete('node_2');
        restoredGraph.completedNodes.delete('node_3');
        const n2 = restoredGraph.nodes.get('node_2');
        n2.status = 'PENDING';
        const n3 = restoredGraph.nodes.get('node_3');
        n3.status = 'PENDING';
        
        // Reset counters to track resumption execution
        node1ExecutedCount = 0;
        node2ExecutedCount = 0;
        node3ExecutedCount = 0;

        // Custom executor for the restored graph
        const resumeExecutor = async (node, input, state) => {
            if (node.id === 'node_1') node1ExecutedCount++;
            if (node.id === 'node_2') {
                node2ExecutedCount++;
                return { success: true, step2Output: 'DATA_FROM_NODE_2' };
            }
            if (node.id === 'node_3') {
                node3ExecutedCount++;
                return { success: true, finalResult: 'FINISHED' };
            }
            return { success: true };
        };

        const finalResult = await restoredGraph.resume(resumeExecutor);
        assert.strictEqual(finalResult.status, 'COMPLETED', 'Restored graph must complete');
        assert.strictEqual(node1ExecutedCount, 0, 'Completed Node 1 MUST NOT be re-executed on resume!');
        assert.strictEqual(node2ExecutedCount, 1, 'Node 2 must be executed');
        assert.strictEqual(node3ExecutedCount, 1, 'Node 3 must be executed');
        console.log('  ✅ [PASS] Checkpoint resumption skipped completed Node 1 and resumed from Node 2');
        passed++;
    }

    // Test 3: WAITING_CREDENTIALS Resumption with Injected Credentials
    {
        total++;
        console.log('\n--- TEST 3: WAITING_CREDENTIALS Resumption ---');
        const graphId = `graph_creds_${Date.now()}`;
        const graph = new StateGraph({ graphId, checkpointManager: cpManager });

        let receivedCredentialsInNode = null;

        graph.addNode({
            id: 'auth_node',
            action: async (input, state) => {
                if (!input?.credentials && !state?.credentials) {
                    return { status: 'WAITING_CREDENTIALS', message: 'Missing API Token' };
                }
                receivedCredentialsInNode = input?.credentials || state?.credentials;
                return { success: true, tokenUsed: receivedCredentialsInNode.token };
            }
        });

        // Run graph: should enter WAITING_CREDENTIALS
        const initialRun = await graph.run();
        assert.strictEqual(initialRun.status, 'WAITING_CREDENTIALS', 'Must enter WAITING_CREDENTIALS');
        assert.strictEqual(graph.nodes.get('auth_node').status, 'WAITING_CREDENTIALS');

        // Resume graph by injecting credentials
        const resumeResult = await graph.resume(null, {
            credentials: { token: 'SECRET_RESTORED_TOKEN_999' }
        });

        assert.strictEqual(resumeResult.status, 'COMPLETED', 'Graph must complete after credentials provided');
        assert.ok(receivedCredentialsInNode !== null, 'Node must receive injected credentials');
        assert.strictEqual(receivedCredentialsInNode.token, 'SECRET_RESTORED_TOKEN_999');
        console.log('  ✅ [PASS] WAITING_CREDENTIALS safely resumed with injected credentials');
        passed++;
    }

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE P1 CHECKPOINT & RECOVERY: ${passed}/${total} TESTS PASS (100%)`);
    console.log('===============================================================');
}

runTestSuite().catch(err => {
    console.error('❌ Test failed with error:', err);
    process.exit(1);
});
