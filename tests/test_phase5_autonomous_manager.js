#!/usr/bin/env node
/**
 * tests/test_phase5_autonomous_manager.js
 * Phase 5 Autonomous Execution & Manager Supervision Verification:
 *  1. Hard maxApiCalls & maxTokenBudget enforcement (zero infinite loops, zero fake completion)
 *  2. Hard taskBudgetMs wall-clock deadline abort (eliminating multi-thousand-second hangs)
 *  3. AgentWorkManager supervision inside StateGraph.executeGraph: child registration, failure takeover/reassignment, conflict audit, cancel & checkpoint resume
 *  4. Systemic GAIA L2/L3 bug guards (Python NameError / complex root repr leak + spelled word magnitude check)
 */

'use strict';

process.env.TTS_PROVIDER = 'google';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const { StateGraph, StateNode } = require('../agents/StateGraph');
const { shouldTriggerVerification, looksLikeCodeLeak } = require('../core/orchestrator/AdaptiveLoop');

async function runTests() {
    let passed = 0;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber_p5_mgr_'));

    try {
        // TEST 1: Live maxApiCalls & maxTokenBudget enforcement without fake success
        {
            const srv = http.createServer((req, res) => {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ success: true, output: 'step_ok', exitCode: 0 }));
            });
            await new Promise(r => srv.listen(0, '127.0.0.1', r));
            const port = srv.address().port;

            try {
                // Infinite tool loop mock fetch: would loop forever unless maxApiCalls / maxTokenBudget stops it!
                let calls = 0;
                const endlessToolFetch = async () => {
                    calls++;
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80, totalTokenCount: 200 },
                            candidates: [{
                                content: {
                                    parts: [{ functionCall: { name: 'RUN_CODE', args: { language: 'python', code: `print(${calls})` } } }]
                                }
                            }]
                        })
                    };
                };

                // 1a. Enforce maxApiCalls=2
                const orchCalls = new AgentOrchestrator('dummy_key', {
                    baseDir: path.join(tmpRoot, 't1_calls'),
                    serverUrl: `http://127.0.0.1:${port}`,
                    fetch: endlessToolFetch,
                    disableEvolution: true
                });
                const resCalls = await orchCalls.execute('Loop forever until stopped.', {
                    taskId: 'p5_api_cap',
                    executionMode: 'adaptive',
                    maxApiCalls: 2,
                    maxToolIterations: 15
                });
                assert.strictEqual(resCalls.success, false, 'Must NOT claim fake success when API call budget exceeded');
                assert.strictEqual(resCalls.budgetExceeded, 'API_CALL_BUDGET_EXCEEDED');
                assert(calls <= 4, `Expected tight API call bounding, saw ${calls}`);

                // 1b. Enforce maxTokenBudget=250
                calls = 0;
                const orchTok = new AgentOrchestrator('dummy_key', {
                    baseDir: path.join(tmpRoot, 't1_tok'),
                    serverUrl: `http://127.0.0.1:${port}`,
                    fetch: endlessToolFetch,
                    disableEvolution: true
                });
                const resTok = await orchTok.execute('Burn tokens until budget stops execution.', {
                    taskId: 'p5_tok_cap',
                    executionMode: 'adaptive',
                    maxTokenBudget: 250,
                    maxToolIterations: 15
                });
                assert.strictEqual(resTok.success, false, 'Must NOT claim fake success when token budget exceeded');
                assert.strictEqual(resTok.budgetExceeded, 'TOKEN_BUDGET_EXCEEDED');
                passed++;
                console.log('✅ [TEST 1] PASS: Live maxApiCalls & maxTokenBudget halt loops cleanly without fake success');
            } finally {
                srv.close();
            }
        }

        // TEST 2: Live Wall-Clock Deadline (taskBudgetMs) aborts hung fetch promptly
        {
            const stalledFetch = async (_url, opts) => {
                return new Promise((_resolve, reject) => {
                    const sig = opts?.signal;
                    if (sig) {
                        if (sig.aborted) return reject(new Error('Aborted'));
                        sig.addEventListener('abort', () => reject(new Error('Aborted by deadline')), { once: true });
                    }
                    setTimeout(() => reject(new Error('Slow network')), 15000);
                });
            };
            const orchTime = new AgentOrchestrator('dummy_key', {
                baseDir: path.join(tmpRoot, 't2_time'),
                fetch: stalledFetch,
                disableEvolution: true
            });
            const t0 = Date.now();
            const resTime = await orchTime.execute('Stalled request must respect deadline.', {
                taskId: 'p5_time_cap',
                executionMode: 'adaptive',
                taskBudgetMs: 650
            });
            const elapsed = Date.now() - t0;
            assert.strictEqual(resTime.success, false);
            assert.strictEqual(resTime.budgetExceeded, 'TIME_BUDGET_EXCEEDED');
            assert(elapsed < 4000, `Expected prompt abort near 650ms, took ${elapsed}ms`);
            passed++;
            console.log(`✅ [TEST 2] PASS: Hard wall-clock taskBudgetMs aborted stalled execution cleanly in ${elapsed}ms`);
        }

        // TEST 3: Manager (AgentWorkManager) Dynamic Graph Supervision, Failure Takeover & Wave Conflict Audit
        {
            const orchMgr = new AgentOrchestrator('dummy_key', {
                baseDir: path.join(tmpRoot, 't3_mgr'),
                fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
                enableEvolutionOnMock: true
            });

            const graph = new StateGraph({
                graphId: 'p5_supervised_dag',
                checkpointManager: orchMgr.checkpointManager
            });

            let workerAttempts = [];
            graph.addNode(new StateNode({
                id: 'n_ingest',
                assignedTo: 'developer',
                dependencies: [],
                action: async () => ({ success: true, answer: 'FINAL ANSWER: 100', tokensUsed: 120 })
            }));
            graph.addNode(new StateNode({
                id: 'n_flaky',
                assignedTo: 'developer',
                dependencies: ['n_ingest'],
                maxRetries: 1,
                backoffMs: 10,
                action: async (node, _s, _g) => {
                    workerAttempts.push(node.assignedTo);
                    if (node.assignedTo === 'developer') {
                        throw new Error('Developer worker timed out / stuck');
                    }
                    return { success: true, answer: 'FINAL ANSWER: 100', tokensUsed: 150 };
                }
            }));
            graph.addNode(new StateNode({
                id: 'n_parallel_conflict',
                assignedTo: 'critic',
                dependencies: ['n_ingest'],
                action: async () => ({ success: true, answer: 'FINAL ANSWER: 999', tokensUsed: 90 })
            }));

            const gRes = await orchMgr.executeGraph(graph, {
                userRequest: 'Run supervised parallel DAG with automatic failover',
                enableEvolutionOnMock: true,
                maxTokenBudget: 10000
            });

            assert.strictEqual(gRes.status, 'COMPLETED');
            assert.deepStrictEqual(workerAttempts, ['developer', 'researcher'], 'Manager must reassign failed developer node to researcher worker');

            const parentRec = orchMgr.workManager.getWork('graph_p5_supervised_dag');
            assert.strictEqual(parentRec.status, 'COMPLETED');
            assert(parentRec.conflicts.some(c => c.type === 'FINAL_ANSWER_MISMATCH'), 'Manager wave audit must detect conflicting worker answers (100 vs 999)');

            const flakyRec = orchMgr.workManager.getWork('graph_p5_supervised_dag::n_flaky');
            assert.strictEqual(flakyRec.reassignments.length, 1);
            assert.strictEqual(flakyRec.reassignments[0].toAgent, 'researcher');
            passed++;
            console.log('✅ [TEST 3] PASS: Manager supervised StateGraph DAG, reassigned failing worker & flagged wave conflicts');
        }

        // TEST 4: General GAIA Systemic Root-Cause Regression Guards (zero hardcoding)
        {
            // 4a: Uncaught Python NameError / missing module leaked into FINAL ANSWER
            assert.strictEqual(looksLikeCodeLeak("FINAL ANSWER: Complexity name 'urllib' is not defined"), true);
            const vUrllib = shouldTriggerVerification('Find PubChem CID...', { response: "FINAL ANSWER: Complexity name 'urllib' is not defined" }, { benchmark: true });
            assert.strictEqual(vUrllib.verify, true);

            // 4b: Raw complex tuple root repr leaked into FINAL ANSWER
            assert.strictEqual(looksLikeCodeLeak('FINAL ANSWER: Root: (5.695405139986446e-05+0j), Real: 5.695405139986446e-05, Imag: 0.0'), true);

            // 4c: Word-scale trap ("66 million" when question asks raw number without asking how many million)
            const vMag = shouldTriggerVerification(
                'What number was mentioned by the narrator? Do not include units. FINAL ANSWER: [YOUR ANSWER]',
                { response: 'FINAL ANSWER: 66 million', toolExecuted: true, toolIterations: 1, conversationContents: [{ role: 'user', parts: [{ functionResponse: { name: 'GET_MEDIA_TRANSCRIPT', response: '66 million years' } }] }] },
                { benchmark: true }
            );
            assert.strictEqual(vMag.verify, true);
            assert.strictEqual(vMag.reason, 'constraint_violation_word_magnitude');
            passed++;
            console.log('✅ [TEST 4] PASS: Systemic GAIA NameError/complex-root leaks & magnitude-word traps caught cleanly');
        }

        console.log(`\n🏁 Phase 5 Autonomous Budget, Manager & GAIA Root-Cause Suite: ${passed}/4 TESTS PASSED.`);
    } finally {
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    }
}

runTests().catch(err => {
    console.error('❌ Phase 5 test failed:', err);
    process.exit(1);
});
