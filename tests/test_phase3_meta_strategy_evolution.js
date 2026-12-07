#!/usr/bin/env node
/**
 * tests/test_phase3_meta_strategy_evolution.js
 * Phase 3 Meta-Learning & Strategy Evolution Verification:
 *  1. Difficulty & epistemic uncertainty estimation across precedent vs conflicting/unseen tasks
 *  2. Novel Strategy Evolution outside fixed STRATEGY_CATALOG + sandboxed A/B + Generalization gate + Rollback
 *  3. Rejection of non-improving, regressing, or over-budget evolved strategies & insufficient data
 *  4. Live mid-task strategy switching inside AgentOrchestrator tool loop on repeated tool failures
 */

'use strict';

process.env.TTS_PROVIDER = 'google';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const { createEvolutionEngine, STRATEGY_CATALOG, MEMORY_PROVENANCE, EPISTEMIC_STATES } = require('../core/evolution');
const { AgentOrchestrator } = require('../agents/AgentOrchestrator');

async function runTests() {
    let passed = 0;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber_p3_meta_'));

    try {
        // TEST 1: Uncertainty & Difficulty Estimation
        {
            const stack = createEvolutionEngine(path.join(tmpRoot, 't1'));
            const fHard = stack.metaLearning.extractTaskFeatures('Analyze multi-hop specification PDF and calculate exact posterior ratio via RUN_CODE');
            const highUnc = stack.metaLearning.estimateDifficultyAndUncertainty(fHard, { episodes: [], semanticKnowledge: [], toolProfiles: {} });
            assert.strictEqual(highUnc.uncertaintyBand, 'HIGH');
            assert(highUnc.difficulty >= 0.6);

            const lowUnc = stack.metaLearning.estimateDifficultyAndUncertainty(fHard, {
                episodes: [{ verified: true, relevanceScore: 0.7 }, { verified: true, relevanceScore: 0.6 }],
                semanticKnowledge: [],
                toolProfiles: {}
            });
            assert(lowUnc.uncertainty < highUnc.uncertainty);
            passed++;
            console.log(`✅ [TEST 1] PASS: Difficulty (${highUnc.difficulty}) & Uncertainty calibrated (High=${highUnc.uncertainty} -> WithPrecedent=${lowUnc.uncertainty})`);
        }

        // TEST 2: Strategy Evolution synthesizes beyond catalog, passes A/B + Cross-Domain Generalization & supports Rollback
        {
            const stack = createEvolutionEngine(path.join(tmpRoot, 't2'), { memoryOptions: { benchmarkCleanMode: true } });

            // First confirm insufficient eval tasks is rejected cleanly
            const tooFew = await stack.metaLearning.runSandboxedStrategyEvolution({
                targetSchema: 'DOCUMENT_PARTITION_EXTRACTION',
                targetTasks: [{ id: 'only_1', prompt: 'Read doc' }],
                sandboxExecutor: async () => ({ passed: true })
            });
            assert.strictEqual(tooFew.adopted, false);
            assert(/insufficient_evaluation_tasks/.test(tooFew.reason));

            // Now run real sandboxed A/B comparison on target + generalization sets
            const targetTasks = [
                { id: 'doc_1', prompt: 'Read large spec partition 1' },
                { id: 'doc_2', prompt: 'Read large spec partition 2' },
                { id: 'doc_3', prompt: 'Extract metric from long article' }
            ];
            const genTasks = [
                { id: 'gen_1', prompt: 'Analyze CSV partition table' },
                { id: 'gen_2', prompt: 'Cross-check JSON report' }
            ];

            const evoOutcome = await stack.metaLearning.runSandboxedStrategyEvolution({
                targetSchema: 'DOCUMENT_PARTITION_EXTRACTION',
                domain: 'research',
                incumbentId: 'adaptive_standard',
                failureDiagnostics: ['truncation_or_refusal', 'missing Search_Artifact partition'],
                targetTasks,
                generalizationTasks: genTasks,
                sandboxExecutor: async (spec, task) => {
                    const hasPartitionProto = Array.isArray(spec.config?.preExecutionProtocol)
                        && spec.config.preExecutionProtocol.some(s => /partition|search_artifact/i.test(s));
                    if (task.id.startsWith('doc_')) {
                        return hasPartitionProto
                            ? { passed: true, evidenceScore: 0.91, tokens: 1200 }
                            : { passed: false, evidenceScore: 0.42, tokens: 1400 };
                    }
                    // Generalization tasks succeed for partition-aware without regressing
                    return hasPartitionProto
                        ? { passed: true, evidenceScore: 0.89, tokens: 1100 }
                        : { passed: true, evidenceScore: 0.82, tokens: 1100 };
                }
            });

            assert.strictEqual(evoOutcome.adopted, true);
            assert(evoOutcome.adoptedStrategyId && !(evoOutcome.adoptedStrategyId in STRATEGY_CATALOG), 'Must adopt newly evolved strategy outside fixed catalog');

            // Verify selectStrategy picks the newly evolved strategy on a matching document task!
            const sel = stack.metaLearning.selectStrategy('Read long technical specification.md section 3', { cleanSelfLearning: true });
            assert.strictEqual(sel.selectedStrategy, evoOutcome.adoptedStrategyId);
            assert.strictEqual(sel.strategyConfig.isEvolved, true);

            // Verify Rollback restores prior strategy
            const rb = stack.metaLearning.rollbackEvolvedStrategy('DOCUMENT_PARTITION_EXTRACTION');
            assert.strictEqual(rb.rolledBack, true);
            const selAfterRb = stack.metaLearning.selectStrategy('Read long technical specification.md section 3', { cleanSelfLearning: true });
            assert.notStrictEqual(selAfterRb.selectedStrategy, evoOutcome.adoptedStrategyId);

            passed++;
            console.log(`✅ [TEST 2] PASS: Evolved strategy [${evoOutcome.adoptedStrategyId}] outperformed incumbent, transferred & rolled back cleanly`);
        }

        // TEST 3: Reject Strategy Candidate that overfits target or regresses on generalization / exceeds token cap
        {
            const stack = createEvolutionEngine(path.join(tmpRoot, 't3'));
            const rejectedOutcome = await stack.metaLearning.runSandboxedStrategyEvolution({
                targetSchema: 'TABULAR_FILTER_AGGREGATION',
                incumbentId: 'adaptive_standard',
                failureDiagnostics: ['quant unverified'],
                targetTasks: [{ id: 't1', prompt: 'csv 1' }, { id: 't2', prompt: 'csv 2' }],
                generalizationTasks: [{ id: 'g1', prompt: 'doc gen' }],
                sandboxExecutor: async (spec, task) => {
                    const isCandidate = spec.strategyId !== 'adaptive_standard';
                    // Candidate passes target slightly better BUT regresses generalization AND explodes tokens
                    if (task.id.startsWith('t')) {
                        return isCandidate ? { passed: true, evidenceScore: 0.9, tokens: 6000 } : { passed: false, evidenceScore: 0.5, tokens: 1000 };
                    }
                    return isCandidate ? { passed: false, evidenceScore: 0.4, tokens: 6000 } : { passed: true, evidenceScore: 0.85, tokens: 1000 };
                }
            });
            assert.strictEqual(rejectedOutcome.adopted, false, 'Must reject candidate that fails generalization or token budget');
            assert(rejectedOutcome.evaluated.every(e => !e.eligible));
            passed++;
            console.log('✅ [TEST 3] PASS: Strategy Evolution strictly rejects overfit/high-token/regressing candidates');
        }

        // TEST 4: Live Mid-Task Strategy Switch inside AgentOrchestrator when repeated tool failures occur
        {
            const srv = http.createServer((req, res) => {
                let body = '';
                req.on('data', c => body += c);
                req.on('end', () => {
                    res.setHeader('Content-Type', 'application/json');
                    if (body.includes('bad_path')) {
                        res.end(JSON.stringify({ success: false, error: 'ENOENT: missing bad_path' }));
                    } else {
                        res.end(JSON.stringify({ success: true, content: 'RECOVERED_CONTENT=42', exitCode: 0, output: '42' }));
                    }
                });
            });
            await new Promise(r => srv.listen(0, '127.0.0.1', r));
            const port = srv.address().port;

            try {
                let callIdx = 0;
                const mockSwitchFetch = async (_url, opts) => {
                    callIdx++;
                    const reqText = String(opts?.body || '');
                    if (callIdx === 1 || callIdx === 2) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                candidates: [{
                                    content: { parts: [{ functionCall: { name: 'READ_FILE', args: { path: `bad_path_${callIdx}.txt` } } }] }
                                }]
                            })
                        };
                    }
                    if (callIdx === 3 && reqText.includes('META-STRATEGY SWITCH DIRECTIVE')) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                candidates: [{
                                    content: { parts: [{ functionCall: { name: 'READ_FILE', args: { path: 'good_path.txt' } } }] }
                                }]
                            })
                        };
                    }
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            candidates: [{ content: { parts: [{ text: 'Recovered via mid-task strategy switch: 42.\nFINAL ANSWER: 42' }] } }]
                        })
                    };
                };

                const orch = new AgentOrchestrator('dummy_key', {
                    baseDir: path.join(tmpRoot, 't4_orch'),
                    serverUrl: `http://127.0.0.1:${port}`,
                    fetch: mockSwitchFetch,
                    enableEvolutionOnMock: true
                });

                const res = await orch.execute('Read fallback config value cleanly.', {
                    taskId: 'p3_mid_switch',
                    executionMode: 'adaptive',
                    enableEvolutionOnMock: true
                });
                assert(Array.isArray(res.strategySwitches) && res.strategySwitches.length >= 1, 'Expected mid-task strategy switch event');
                assert.notStrictEqual(res.strategySwitches[0].toStrategy, res.strategySwitches[0].fromStrategy);
                assert(['adaptive_verified', 'graph_parallel_dag'].includes(res.strategySwitches[0].toStrategy));
                assert(res.result.includes('42'));
                passed++;
                console.log('✅ [TEST 4] PASS: AgentOrchestrator detected repeated tool failures and performed live mid-task strategy switch');
            } finally {
                if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
                srv.close();
            }
        }

        console.log(`\n🏁 Phase 3 Meta-Learning & Strategy Evolution Suite: ${passed}/4 TESTS PASSED.`);
    } finally {
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    }
    process.exit(0);
}

runTests().catch(err => {
    console.error('❌ Phase 3 test failed:', err);
    process.exit(1);
});
