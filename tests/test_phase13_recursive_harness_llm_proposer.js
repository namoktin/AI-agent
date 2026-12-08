/**
 * Suite 50: Phase 13 — Real DynamicLLMProposer Wiring, Proposal Source Provenance (LLM vs HEURISTIC),
 * Answer/Rubric Leakage Scrubbing, Identical-Output Guard, Pareto-Aware Multi-Round Recursion,
 * Auto-Rollback, Harness-Level Transfer Validation & Memory Update, 4-Split Disjoint Benchmark + CI Stats.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    RecursiveHarnessOptimizer,
    HarnessRegistry,
    EXPLORATION_MODES,
    LESSON_STATES,
    PROPOSAL_SOURCES,
    stripAnswerLeakage,
    evaluateParetoAdoption
} = require('../core/harness');

const {
    buildBenchmarkSplits,
    sanitizeTaskForAgent,
    evaluateTaskOutput,
    evaluateJobBenchWeightedRubric,
    computeConfidenceInterval95,
    computePairedBootstrapDeltaCI
} = require('../benchmarks/harness2_eval/suite_and_evaluators');

let passed = 0;
let total = 0;

async function runTest(name, fn) {
    total++;
    try {
        await fn();
        passed++;
        console.log(`✅ [PASS] ${name}`);
    } catch (err) {
        console.error(`❌ [FAIL] ${name}:`, err.message);
        if (err.stack) console.error(err.stack);
    }
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function main() {
    const tmpBase = makeTempDir('cyber-p13-');
    try {
        // 1. Strict provenance: LLM proposer vs Heuristic fallback NEVER mislabeled
        await runTest('1. DynamicLLMProposer records proposalSource=LLM; heuristic fallback NEVER sets llmSelfImprovementVerified=true', async () => {
            const reg1 = new HarnessRegistry(path.join(tmpBase, 'r_llm'));
            let llmCallCount = 0;
            const optWithLlm = new RecursiveHarnessOptimizer({
                baseDir: path.join(tmpBase, 'r_llm'),
                registry: reg1,
                callModelFn: async ({ model, prompt }) => {
                    llmCallCount++;
                    // Assert hidden rubrics / expected answers NEVER leaked into proposer prompt!
                    assert.strictEqual(prompt.includes('SECRET_HIDDEN_ANSWER_XYZ'), false, 'Hidden answer leaked to LLM proposer!');
                    return {
                        modelUsed: model || 'gemini-3.5-flash-lite',
                        tokenUsage: { totalTokens: 420 },
                        text: JSON.stringify({
                            candidates: [{
                                id: `cand_llm_r${llmCallCount}`,
                                scope: 'general',
                                domain: 'coding_debugging',
                                rootCauseAnalysis: 'Missing boundary checks in cache TTL expiration',
                                rationale: 'Add explicit boundary-condition self-verification directive',
                                expectedMetrics: { outputQualityDelta: '+0.25' },
                                regressionRisk: 'low',
                                verificationCriteria: ['Pass all edge-case unit tests with 0 regressions'],
                                edits: {
                                    systemPrompts: { adaptiveDirective: `LLM-proposed edge-case verification round ${llmCallCount}` },
                                    guardrails: { appendRules: [`Verify boundary conditions before returning code (round ${llmCallCount}).`] }
                                }
                            }]
                        })
                    };
                }
            });

            const resLlm = await optWithLlm.runRecursiveOptimization({
                domain: 'coding_debugging',
                explorationMode: EXPLORATION_MODES.SEQUENTIAL,
                evalTasks: [
                    { id: 't1', prompt: 'Implement cache', expected_answer: 'SECRET_HIDDEN_ANSWER_XYZ' },
                    { id: 't2', prompt: 'Implement breaker' }
                ],
                validationTasks: [{ id: 'v1', prompt: 'Validate parser' }],
                crossDomainCheckTasks: [{ id: 'x1', domain: 'error_recovery', prompt: 'Cross-domain check' }],
                budgets: { maxRecursionDepth: 2, minRounds: 2, maxCandidates: 1 },
                probeExecutor: async (snap, task, meta) => {
                    const isBase = meta.label === 'baseline' || meta.label === 'val_baseline' || meta.label === 'cross_baseline';
                    const isR2 = meta.label.startsWith('r2_');
                    const score = isBase ? 0.50 : (isR2 ? 0.95 : 0.80);
                    return {
                        passed: !isBase,
                        taskScore: score,
                        evidenceVerified: !isBase,
                        evidenceScore: score,
                        outputText: isBase ? `base_out_${task.id}` : (isR2 ? `r2_out_${task.id}` : `r1_out_${task.id}`),
                        tokens: 600,
                        latencyMs: 300
                    };
                }
            });

            assert.ok(llmCallCount >= 2, `Expected >=2 live proposer calls across multi-round recursion, got ${llmCallCount}`);
            assert.strictEqual(resLlm.roundsExecuted, 2);
            assert.strictEqual(resLlm.adopted, true);
            assert.strictEqual(resLlm.proposerTelemetry.winningProposalSource, PROPOSAL_SOURCES.LLM);
            assert.strictEqual(resLlm.proposerTelemetry.llmSelfImprovementVerified, true);
            assert.strictEqual(resLlm.validationCheck.checked, true);
            assert.strictEqual(resLlm.validationCheck.passed, true);
            assert.strictEqual(resLlm.crossDomainCheck.checked, true);

            // Now prove heuristic fallback (when LLM throws) NEVER claims llmSelfImprovementVerified=true!
            const reg2 = new HarnessRegistry(path.join(tmpBase, 'r_heur'));
            const optFallback = new RecursiveHarnessOptimizer({
                baseDir: path.join(tmpBase, 'r_heur'),
                registry: reg2,
                callModelFn: async () => { throw new Error('Simulated LLM outage'); }
            });
            const resHeur = await optFallback.runRecursiveOptimization({
                domain: 'coding_debugging',
                evalTasks: [{ id: 't1', prompt: 'Task 1' }, { id: 't2', prompt: 'Task 2' }],
                budgets: { maxRecursionDepth: 1, maxCandidates: 1 },
                probeExecutor: async (snap, task, meta) => {
                    const isBase = meta.label === 'baseline';
                    return {
                        passed: !isBase,
                        taskScore: isBase ? 0.4 : 0.9,
                        evidenceVerified: !isBase,
                        evidenceScore: isBase ? 0.4 : 0.9,
                        outputText: isBase ? 'base' : 'heur_improved',
                        tokens: 500,
                        latencyMs: 250
                    };
                }
            });
            assert.strictEqual(resHeur.adopted, true);
            assert.strictEqual(resHeur.proposerTelemetry.winningProposalSource, PROPOSAL_SOURCES.HEURISTIC);
            assert.strictEqual(resHeur.proposerTelemetry.llmSelfImprovementVerified, false, 'Heuristic fallback must NEVER report llmSelfImprovementVerified=true');
        });

        // 2. Identical-output anti-gaming guard & Pareto cost-bloat rejection + rejectedExperiments ledger
        await runTest('2. Identical-output anti-gaming guard & Pareto cost rejection populate rejectedExperiments ledger', async () => {
            const pIdentical = evaluateParetoAdoption({
                incumbentEval: { compositeScore: 0.70, verifiedRate: 0.5, avgTokens: 1000, avgLatencyMs: 1000 },
                candidateEval: { compositeScore: 0.85, verifiedRate: 0.8, avgTokens: 1000, avgLatencyMs: 1000 },
                regressions: 0,
                identicalOutputRate: 1.0
            });
            assert.strictEqual(pIdentical.accepted, false);
            assert.strictEqual(pIdentical.reason, 'identical_outputs_no_meaningful_change');

            const pBloated = evaluateParetoAdoption({
                incumbentEval: { compositeScore: 0.70, verifiedRate: 0.7, avgTokens: 1000, avgLatencyMs: 1000 },
                candidateEval: { compositeScore: 0.75, verifiedRate: 0.7, avgTokens: 2500, avgLatencyMs: 1000 },
                regressions: 0,
                identicalOutputRate: 0,
                maxTokenRatio: 1.45
            });
            assert.strictEqual(pBloated.accepted, false);
            assert.ok(pBloated.reason.includes('pareto_dominated_by_token_cost'));

            const reg = new HarnessRegistry(path.join(tmpBase, 'r_ident'));
            const opt = new RecursiveHarnessOptimizer({ baseDir: path.join(tmpBase, 'r_ident'), registry: reg });
            const res = await opt.runRecursiveOptimization({
                domain: 'general',
                evalTasks: [{ id: 't1', prompt: 'A' }, { id: 't2', prompt: 'B' }],
                budgets: { maxRecursionDepth: 1, maxCandidates: 1 },
                probeExecutor: async () => ({
                    passed: true, taskScore: 0.8, evidenceVerified: true, evidenceScore: 0.8,
                    outputText: 'EXACT_IDENTICAL_OUTPUT', tokens: 500, latencyMs: 200
                })
            });
            assert.strictEqual(res.adopted, false);
            assert.ok(res.rejectedExperiments.some(r => r.reason === 'identical_outputs_no_meaningful_change'));
        });

        // 3. Auto-rollback on hidden holdout regression + Harness-Level Lesson Transfer Validation (PROMOTE & DEMOTE)
        await runTest('3. Post-adoption holdout regression triggers auto-rollback & Harness-Level transfer memory demotion/promotion', async () => {
            const dir = path.join(tmpBase, 'r_rb');
            const reg = new HarnessRegistry(dir);
            const opt = new RecursiveHarnessOptimizer({ baseDir: dir, registry: reg });

            // Commit a simulated adopted version & lesson
            const baseSnap = reg.getActiveSnapshot();
            const patched = reg.materializeCandidate(baseSnap.components, {
                systemPrompts: { adaptiveDirective: 'Overfitted patch' }
            });
            const adopted = reg.commitVersion(patched, { author: 'test', rationale: 'test adoption', activate: true });
            const lessonGood = opt.persistLesson({ domain: 'coding_debugging', hypothesis: 'General verification checklist' });
            const lessonBad = opt.persistLesson({ domain: 'coding_debugging', hypothesis: 'Overfitted coding hack' });

            // Promote good lesson on unseen transfer
            const promoted = opt.validateLessonTransfer({ lessonId: lessonGood.lessonId, targetDomain: 'error_recovery', transferGain: 0.18, regressions: 0 });
            assert.strictEqual(promoted.status, LESSON_STATES.VALIDATED_TRANSFER);
            assert.ok(promoted.validatedTransferDomains.includes('error_recovery'));
            assert.ok(opt.getApplicableLessons('error_recovery').some(l => l.lessonId === lessonGood.lessonId));

            // Simulate holdout regression -> auto-rollback + demote bad lesson
            const rb = await opt.verifyAdoptedOnHoldoutOrRollback({
                previousVersion: baseSnap.version,
                adoptedVersion: adopted.version,
                adoptedLessonId: lessonBad.lessonId,
                holdoutTasks: [{ id: 'h1', domain: 'unseen_domain', prompt: 'Holdout 1' }],
                probeExecutor: async (snap, task, meta) => ({
                    passed: meta.label === 'holdout_base',
                    taskScore: meta.label === 'holdout_base' ? 1.0 : 0.2
                })
            });
            assert.strictEqual(rb.rolledBack, true);
            assert.strictEqual(reg.getActiveSnapshot().version, baseSnap.version, 'Active version must roll back cleanly');
            assert.strictEqual(opt.getApplicableLessons('coding_debugging').some(l => l.lessonId === lessonBad.lessonId), false, 'Demoted lesson must be excluded from retrieval');
        });

        // 4. Answer/Rubric leakage scrubber strips rubrics, unit tests & credentials
        await runTest('4. stripAnswerLeakage scrubs hidden rubrics, unit tests, expected answers & API keys', async () => {
            const dirty = {
                taskId: 'x1',
                expectedExact: '42',
                rubrics: [{ weight: 10, rubric: 'secret rubric' }],
                unitTestCode: 'assert.strictEqual(add(1,2), 3)',
                apiKey: 'AIzaSyFakeSecretKey123456789012345',
                output: 'Result with key AIzaSyFakeSecretKey123456789012345 and expected_answer: 99'
            };
            const clean = stripAnswerLeakage(dirty);
            assert.strictEqual(clean.expectedExact, undefined);
            assert.strictEqual(clean.rubrics, undefined);
            assert.strictEqual(clean.unitTestCode, undefined);
            assert.strictEqual(clean.apiKey, '[REDACTED_CREDENTIAL]');
            assert.strictEqual(clean.output.includes('AIzaSyFake'), false);
            assert.strictEqual(clean.output.includes('expected_answer: 99'), false);
        });

        // 5. 4-Split Multi-Domain Benchmark Suite Disjointness, Real MIT JobBench Cache, Deterministic Node Evaluator & CI Math
        await runTest('5. 4-Split Benchmark (16 tasks / 8 domains / 4 MIT JobBench), deterministic Node sandbox & 95% CI stats', async () => {
            const splits = buildBenchmarkSplits();
            assert.strictEqual(splits.training.length, 4);
            assert.strictEqual(splits.optimization.length, 4);
            assert.strictEqual(splits.validation.length, 4);
            assert.strictEqual(splits.final_holdout.length, 4);

            // Verify sanitizeTaskForAgent strips hiddenEvaluator completely
            const safeTask = sanitizeTaskForAgent(splits.final_holdout[0]);
            assert.strictEqual(safeTask.hiddenEvaluator, undefined);

            // Verify deterministic Node code evaluator grades a real working vs buggy solution accurately
            const lruTask = splits.optimization.find(t => t.id === 'opt_coding_lru_ttl');
            const buggyEval = await evaluateTaskOutput(lruTask, '```js\nclass TTLLRUCache { constructor(){} set(){} get(){} delete(){return false;} size(){return 0;} keys(){return [];} }\nmodule.exports = { TTLLRUCache };\n```');
            assert.strictEqual(buggyEval.passed, false);
            assert.ok(buggyEval.taskScore < 0.5);

            // Verify official JobBench weighted rubric calculation
            const jbScore = await evaluateJobBenchWeightedRubric('Comprehensive memo + clause table', [
                { weight: 10, rubric: 'R0', criterion: ['c0'] },
                { weight: 5, rubric: 'R1', criterion: ['c1'] }
            ], async () => JSON.stringify({ verdicts: [{ index: 0, pass: true, reason: 'ok' }, { index: 1, pass: false, reason: 'missing' }] }));
            assert.strictEqual(jbScore.earnedWeight, 10);
            assert.strictEqual(jbScore.totalWeight, 15);
            assert.ok(Math.abs(jbScore.taskScore - 0.6667) < 0.001);

            // Verify statistical 95% CI & paired bootstrap delta CI
            const ci = computeConfidenceInterval95([0.6, 0.7, 0.8, 0.9]);
            assert.strictEqual(ci.mean, 0.75);
            assert.ok(ci.ci95Low < ci.mean && ci.ci95High > ci.mean);
            const boot = computePairedBootstrapDeltaCI([0.4, 0.5, 0.45, 0.5], [0.85, 0.9, 0.88, 0.92], { iterations: 1000, seed: 42 });
            assert.strictEqual(boot.statisticallySignificantPositive, true);
            assert.ok(boot.meanDelta > 0.35);
        });

        console.log(`\n🏁 SUITE 50 SUMMARY: ${passed}/${total} TESTS PASSED`);
        if (passed !== total) process.exit(1);
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
