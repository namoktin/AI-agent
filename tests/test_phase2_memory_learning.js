#!/usr/bin/env node
/**
 * tests/test_phase2_memory_learning.js
 * Phase 2 Verification:
 *  1. Episodic Learning captures goal/plan/steps/tools/failures/causes/strategy/verifiedOutcome (rejecting false successes)
 *  2. Strategic Learning distills multi-step workflow protocols & injects guidance on next similar task
 *  3. Memory Adaptation: retrievalCount != confidence, Bayesian reuse calibration, duplicate consolidation & contradiction quarantine
 *  4. Cross-Task Transfer across distinct domains from CLEAN memory (zero seed leakage)
 */

'use strict';

process.env.TTS_PROVIDER = 'google';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const {
    createEvolutionEngine,
    EPISTEMIC_STATES,
    MEMORY_PROVENANCE,
    inferStructuralSchema
} = require('../core/evolution');
const { AgentOrchestrator } = require('../agents/AgentOrchestrator');

async function runTests() {
    let passed = 0;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber_p2_mem_'));

    try {
        // TEST 1: Episodic Learning captures full reflection & NEVER saves unverified/failed run as verified strategy
        {
            const dir = path.join(tmpRoot, 't1');
            const stack = createEvolutionEngine(dir, { memoryOptions: { benchmarkCleanMode: true } });

            const badGoal = 'Calculate percentage of APAC revenue in holdout_metrics.csv via RUN_CODE';
            const prepBad = stack.evolutionLoop.prepareTaskExecution({ taskId: 'ep_fail_1', userRequest: badGoal });
            const badEvo = await stack.evolutionLoop.finalizeTaskEvolution({
                taskId: 'ep_fail_1',
                userRequest: badGoal,
                prepResult: prepBad,
                result: {
                    success: true,
                    result: 'I think APAC revenue is 50%.', // False success: claim without any RUN_CODE!
                    toolCalls: [],
                    evidence: []
                },
                context: { requireEvidence: true, cleanSelfLearning: true }
            });

            assert.strictEqual(badEvo.verificationReport.evidenceVerified, false);
            assert.strictEqual(badEvo.cognitiveUpdate.epistemicState, EPISTEMIC_STATES.INFERRED);
            const epsAfterBad = stack.memorySystem._readEpisodes();
            assert.strictEqual(epsAfterBad.length, 1);
            assert.strictEqual(epsAfterBad[0].verified, false);
            assert.strictEqual(epsAfterBad[0].episodeReflection.successfulStrategy, null, 'Wrong/unverified run MUST NOT record successfulStrategy');
            assert(epsAfterBad[0].episodeReflection.failureRootCauses.includes('MISSING_TOOL_VERIFICATION'));

            // Now verified execution with RUN_CODE + READ_FILE
            const goodGoal = 'Read train_inventory.csv and compute filtered group alpha revenue via RUN_CODE';
            const prepGood = stack.evolutionLoop.prepareTaskExecution({ taskId: 'ep_ok_1', userRequest: goodGoal });
            const goodEvo = await stack.evolutionLoop.finalizeTaskEvolution({
                taskId: 'ep_ok_1',
                userRequest: goodGoal,
                prepResult: prepGood,
                result: {
                    success: true,
                    result: 'Total alpha revenue computed via RUN_CODE: 99.',
                    toolCalls: [
                        { name: 'READ_FILE', args: { path: 'train_inventory.csv' }, success: true, output: 'item,group,units,unit_cost\nA1,alpha,12,4.5\nC3,alpha,15,3.0' },
                        { name: 'RUN_CODE', args: { language: 'python', code: 'print(99)' }, success: true, output: '99' }
                    ],
                    evidence: [{ source: 'RUN_CODE', snippet: 'Total alpha revenue 99 for train_inventory' }],
                    executionTimeMs: 420,
                    stats: { taskUsage: { totalTokens: 850 } }
                },
                context: { requireEvidence: true, cleanSelfLearning: true }
            });

            assert.strictEqual(goodEvo.verificationReport.evidenceVerified, true);
            assert.strictEqual(goodEvo.cognitiveUpdate.epistemicState, EPISTEMIC_STATES.VERIFIED);
            const okEp = stack.memorySystem._readEpisodes().find(e => e.taskId === 'ep_ok_1');
            assert.strictEqual(okEp.provenance, MEMORY_PROVENANCE.SELF_LEARNED);
            assert(okEp.episodeReflection.successfulStrategy !== null);
            assert(okEp.workflowSteps.length >= 3);
            passed++;
            console.log('✅ [TEST 1] PASS: Episodic reflection blocks unverified false-successes & records verified workflow');
        }

        // TEST 2: Strategic Learning distills multi-step workflows & injects them into next unseen task prompt
        {
            const dir = path.join(tmpRoot, 't2');
            const stack = createEvolutionEngine(dir, { memoryOptions: { benchmarkCleanMode: true } });

            const docTaskA = 'Analyze hyperion_spec_v42.md sections via READ_FILE and extract quorum parameter R=3, W=4, N=5';
            const prepA = stack.evolutionLoop.prepareTaskExecution({ taskId: 'doc_a', userRequest: docTaskA });
            await stack.evolutionLoop.finalizeTaskEvolution({
                taskId: 'doc_a',
                userRequest: docTaskA,
                prepResult: prepA,
                result: {
                    success: true,
                    result: 'Verified from hyperion_spec_v42.md Section 2: R=3, W=4, N=5.',
                    toolCalls: [{ name: 'READ_FILE', args: { path: 'hyperion_spec_v42.md' }, success: true, output: 'Section 2: Quorum R = 3, W = 4, N = 5' }],
                    evidence: [{ source: 'READ_FILE', snippet: 'Section 2: Quorum R = 3, W = 4, N = 5' }]
                },
                context: { requireEvidence: true, cleanSelfLearning: true }
            });

            // Task B: Structurally similar document extraction in different context
            const docTaskB = 'Read long_architecture.md report section 4 and extract exact timeout parameters';
            const prepB = stack.evolutionLoop.prepareTaskExecution({ taskId: 'doc_b', userRequest: docTaskB, context: { cleanSelfLearning: true } });
            const guidance = stack.evolutionLoop.buildPromptGuidance(prepB);

            assert.strictEqual(prepB.retrievedContext.retrievalMeta.legacyExperiencesCount, 0);
            assert(guidance.includes('[META-LEARNING TRANSFER PRINCIPLES & PROTOCOLS]'), 'Missing distilled protocol guidance');
            assert(guidance.includes('DOCUMENT_PARTITION_EXTRACTION'), 'Missing structural schema');
            assert(guidance.includes('partition_or_search_full_source_without_truncation'), 'Missing concrete workflow steps');
            passed++;
            console.log('✅ [TEST 2] PASS: Strategic Learning distills concrete workflow protocols into unseen tasks');
        }

        // TEST 3: Memory Adaptation (retrievalCount != confidence, consolidation, quarantine)
        {
            const dir = path.join(tmpRoot, 't3');
            const stack = createEvolutionEngine(dir, { memoryOptions: { benchmarkCleanMode: true } });
            const proof = stack.memorySystem.issuePipelineProof('adapt_1');

            const lowConfEp = stack.memorySystem.recordEpisode({
                taskId: 'adapt_1',
                goal: 'Hypothesized cache eviction heuristic',
                domain: 'coding',
                lesson: 'Unverified hypothesis guess',
                provenance: MEMORY_PROVENANCE.UNVERIFIED_INFERENCE,
                epistemicState: EPISTEMIC_STATES.HYPOTHESIS,
                confidence: 0.32,
                pipelineProof: proof
            });

            // Retrieve 6 times cleanly
            for (let i = 0; i < 6; i++) {
                stack.memorySystem.markRetrievedMemories({ episodeIds: [lowConfEp.episodeId] });
            }
            const afterRet = stack.memorySystem._readEpisodes().find(e => e.episodeId === lowConfEp.episodeId);
            assert.strictEqual(afterRet.retrievalCount, 6);
            assert.strictEqual(afterRet.confidence, 0.32, 'Retrieval frequency MUST NOT raise confidence');

            // Record 2 failed reuse cycles -> consolidateMemories must quarantine bad episode
            afterRet.reuseCount = 2;
            afterRet.reuseSuccesses = 0;
            stack.memorySystem._writeEpisodes([afterRet]);
            const cons = stack.cognitiveAdapter.consolidateMemories();
            assert(cons.quarantinedEpisodes >= 1);
            assert.strictEqual(stack.memorySystem._readEpisodes()[0].quarantined, true);

            // Duplicate verified episodes merge cleanly via consolidateMemories
            const verEps = [];
            for (let k = 0; k < 6; k++) {
                const p2 = stack.memorySystem.issuePipelineProof(`dup_${k}`);
                verEps.push(stack.memorySystem.recordEpisode({
                    taskId: `dup_${k}`,
                    goal: k < 2 ? 'Compute filtered tabular CSV revenue sums in python' : `Unique engineering task pattern ${k}`,
                    domain: 'data_analysis',
                    strategyUsed: 'adaptive_verified',
                    provenance: MEMORY_PROVENANCE.SELF_LEARNED,
                    epistemicState: EPISTEMIC_STATES.VERIFIED,
                    verified: true,
                    pipelineProof: p2,
                    confidence: 0.8
                }));
            }
            const cons2 = stack.cognitiveAdapter.consolidateMemories();
            assert(cons2.consolidatedEpisodes >= 1, 'Expected similar verified episodes to consolidate');
            passed++;
            console.log('✅ [TEST 3] PASS: Memory Adaptation decouples retrievalCount from confidence & consolidates/quarantines');
        }

        // TEST 4: Cross-Task Transfer across distinct domains from CLEAN memory via AgentOrchestrator
        {
            const dir = path.join(tmpRoot, 't4_clean_orch');
            let turnCall = 0;
            const smartTransferFetch = async (_url, opts) => {
                turnCall++;
                const body = JSON.parse(opts.body);
                const fullPrompt = JSON.stringify(body);
                const sawTransferredRecoveryGuidance = fullPrompt.includes('FAULT_RECOVERY_PIPELINE') || fullPrompt.includes('pivot_to_alternate_fallback_tool');

                // Task 1 teaches FAULT_RECOVERY_PIPELINE from API/file error -> fallback recovery
                if (turnCall === 1) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            candidates: [{
                                content: {
                                    parts: [
                                        { text: 'Trying primary source then switching fallback cleanly.' },
                                        { functionCall: { name: 'RUN_CODE', args: { language: 'python', code: 'print(200)' } } }
                                    ]
                                }
                            }]
                        })
                    };
                }
                if (turnCall === 2) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            candidates: [{ content: { parts: [{ text: 'Recovered API error 429 cleanly using alternate channel and verified via RUN_CODE output 200.\nFINAL ANSWER: 200' }] } }]
                        })
                    };
                }
                // Task 2: Different domain (workflow DAG failure diagnosis) — agent benefits ONLY if clean memory transferred structural principle!
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{
                            content: {
                                parts: [{
                                    text: sawTransferredRecoveryGuidance
                                        ? 'TRANSFERRED_SUCCESS: Applied FAULT_RECOVERY_PIPELINE protocol from prior recovery experience.\nFINAL ANSWER: FAULT_RECOVERY_PIPELINE'
                                        : 'NO_TRANSFER_DETECTED\nFINAL ANSWER: NONE'
                                }]
                            }
                        }]
                    })
                };
            };

            // Mock tool server for RUN_CODE in Task 1
            const http = require('http');
            const srv = http.createServer((req, res) => {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ success: true, exitCode: 0, output: '200', logs: ['200'], executionTimeMs: 5 }));
            });
            await new Promise(r => srv.listen(0, '127.0.0.1', r));
            const port = srv.address().port;

            try {
                const orch = new AgentOrchestrator('dummy_key', {
                    baseDir: dir,
                    serverUrl: `http://127.0.0.1:${port}`,
                    fetch: smartTransferFetch,
                    enableEvolutionOnMock: true
                });
                orch.memorySystem.benchmarkCleanMode = true;

                // Source Task A (API error recovery domain)
                const resA = await orch.execute('Recover from HTTP 429 timeout error on external API endpoint by switching fallback tool and verifying code output 200.', {
                    taskId: 'cross_src_api',
                    domain: 'error_recovery',
                    benchmark: true,
                    cleanSelfLearning: true,
                    benchmarkCleanMode: true,
                    executionMode: 'adaptive'
                });
                assert.strictEqual(resA.evolutionSummary.legacyExperiencesCount, 0, 'Must NOT load legacy experiences.json');

                // Unseen Target Task B in a DIFFERENT domain (workflow automation diagnosis)
                const resB = await orch.execute('Diagnose broken ETL workflow timeout error and recommend recovery fallback path without repeating failing step.', {
                    taskId: 'cross_tgt_workflow',
                    domain: 'workflow_automation',
                    benchmark: true,
                    cleanSelfLearning: true,
                    benchmarkCleanMode: true,
                    executionMode: 'adaptive'
                });
                assert(resB.result.includes('TRANSFERRED_SUCCESS'), `Expected cross-domain transferred principle in clean prompt, got: ${resB.result}`);
                assert.strictEqual(resB.evolutionSummary.legacyExperiencesCount, 0);
                assert.strictEqual(inferStructuralSchema('Diagnose broken ETL workflow timeout error'), 'FAULT_RECOVERY_PIPELINE');
                passed++;
                console.log('✅ [TEST 4] PASS: Clean Cross-Task Transfer succeeds across domains with zero legacy seed leakage');
            } finally {
                srv.close();
            }
        }

        console.log(`\n🏁 Phase 2 Episodic, Strategic & Cross-Task Memory Suite: ${passed}/4 TESTS PASSED.`);
    } finally {
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    }
}

runTests().catch(err => {
    console.error('❌ Phase 2 test failed:', err);
    process.exit(1);
});
