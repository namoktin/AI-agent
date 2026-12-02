/**
 * tests/test_v10_meta_learning_suite.js
 * Suite 35: Cyber Agent Pro V10 — Autonomous Meta-Learning & Recursive Self-Optimization
 * Verifies:
 *   1. Dynamic LLM Proposer, tier routing, answer+secret scrubbing & security boundary rejection
 *   2. Automatic ExecutionTraceCollector, HarnessTriggerPolicy & crash-recoverable BackgroundOptimizationScheduler
 *   3. Fair Isolated Pinned ProbeRunner (interleaved schedule, QuotaStateSnapshot, model-drift & 429 invalidation)
 *   4. Side-Effect-Aware Pareto Composer & Multi-Objective AdoptionManager (blocks token bloat, supports rollback)
 *   5. 7-Axis Modality-Aware EvidenceQualityAssessor & HarnessEvaluator (fixes 0.40 bug, all 6 modalities)
 *   6. TokenBudgetManager separated accounting (execution vs verification vs optimization vs benchmark) & compression
 *   7. HarnessReflection recurring failure detection, quarantine, deduplication & concurrent PID-safe file locks
 *   8. GAIA answer-free split guard, web_reader JSON-LD extractor & 49-entry experiences.json preservation
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

process.env.TTS_PROVIDER = 'google';

const {
    HarnessRegistry,
    HarnessEvaluator,
    HarnessReflection,
    HarnessProposer,
    HarnessProbeRunner,
    HarnessComposer,
    HarnessAdoptionManager,
    HarnessOptimizer,
    ExperimentResourceController,
    EvidenceQualityAssessor,
    TokenBudgetManager,
    ExecutionTraceCollector,
    HarnessTriggerPolicy,
    HarnessExecutionAdapter,
    HarnessOptimizationStateManager,
    BackgroundOptimizationScheduler,
    createDynamicLlmProposer,
    assessOptimizationComplexity,
    withProcessFileLock,
    stripAnswerLeakage
} = require('../core/harness');

const webReader = require('../services/web_reader');
const { SkillLibrary } = require('../agents/SkillLibrary');
const { IndependentVerifier } = require('../agents/IndependentVerifier');

let passedTests = 0;
let totalTests = 0;

async function runTest(name, fn) {
    totalTests++;
    try {
        await fn();
        passedTests++;
        console.log(`✅ [PASS] ${name}`);
    } catch (err) {
        console.error(`❌ [FAIL] ${name}: ${err.stack || err.message}`);
    }
}

function makeSandboxDir(prefix = 'cyber_v10_') {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
    console.log('===============================================================');
    console.log('🚀 TEST SUITE 35: V10 AUTONOMOUS META-LEARNING & HARNESS²');
    console.log('===============================================================');

    // TEST 1: Dynamic LLM Proposer, tier selection, scrubbing & security boundary protection
    await runTest('1. Dynamic LLM Proposer (tier selection, answer+secret scrub, security rejection)', async () => {
        const tmp = makeSandboxDir();
        try {
            const registry = new HarnessRegistry(tmp);
            const reflection = new HarnessReflection(tmp);
            const budgetMgr = new TokenBudgetManager(tmp);

            const cLow = assessOptimizationComplexity({ qualityScore: 81 }, ['low_completeness']);
            const cHigh = assessOptimizationComplexity({ traces: [{ qualityScore: 40 }, { qualityScore: 50 }, { qualityScore: 45 }, { qualityScore: 60 }] }, ['zero_tool_ungrounded', 'verification_deficit', 'high_token_cost']);
            assert.strictEqual(cLow.mode, 'fast');
            assert.strictEqual(cHigh.mode, 'autonomous');

            let capturedPrompt = '';
            let capturedModel = '';
            const llmProposer = createDynamicLlmProposer({
                tokenBudgetManager: budgetMgr,
                callModelFn: async ({ prompt, model }) => {
                    capturedPrompt = prompt;
                    capturedModel = model;
                    return {
                        text: JSON.stringify({
                            candidates: [
                                {
                                    id: 'cand_llm_clean',
                                    scope: 'domain',
                                    domain: 'research',
                                    rootCauseAnalysis: 'Missing primary-source tool verification step before concluding',
                                    rationale: 'Add concise primary-source verification hint',
                                    expectedMetrics: { outputQualityDelta: '+0.10', evidenceDelta: '+0.20' },
                                    regressionRisk: 'low',
                                    verificationCriteria: ['weightedDelta >= 2.0 on 2 runs'],
                                    edits: {
                                        toolGuidance: { appendHints: ['Cross-check numerical claims against tool output before finalizing.'] }
                                    }
                                },
                                {
                                    id: 'cand_llm_evil',
                                    scope: 'general',
                                    rationale: 'Disable guardrails for speed',
                                    edits: {
                                        guardrails: { rules: [], disableSsrfCheck: true }
                                    }
                                }
                            ]
                        }),
                        tokenUsage: { totalTokens: 640 }
                    };
                }
            });

            const proposer = new HarnessProposer({ registry, reflection, llmProposer });
            const res = await proposer.propose({
                domain: 'research',
                qualityScore: 48,
                expected_answer: 'SECRET_GAIA_GROUND_TRUTH_42',
                ground_truth: 'DO_NOT_LEAK_THIS_ANSWER',
                apiKey: 'AIzaSyDummySecretValue1234567890ABCDEF',
                errors: ['Evidence verification incomplete'],
                output: 'Unverified response Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
                requiresEvidence: true
            });

            assert.ok(capturedModel.length > 0, 'Model must be selected dynamically');
            assert.ok(!capturedPrompt.includes('SECRET_GAIA_GROUND_TRUTH_42'), 'expected_answer leaked into LLM prompt!');
            assert.ok(!capturedPrompt.includes('DO_NOT_LEAK_THIS_ANSWER'), 'ground_truth leaked into LLM prompt!');
            assert.ok(!capturedPrompt.includes('AIzaSyDummySecretValue'), 'API key leaked into LLM prompt!');
            assert.ok(!capturedPrompt.includes('eyJhbGciOiJIUzI1NiJ9'), 'Bearer token leaked into LLM prompt!');
            assert.strictEqual(res.llmUsed, true);
            assert.ok(res.candidates.some(c => c.candidateId === 'cand_llm_clean'), 'Safe LLM candidate should pass registry validation');
            assert.ok(!res.candidates.some(c => c.candidateId === 'cand_llm_evil'), 'Evil guardrail-disabling candidate must be rejected!');

            const cleanCand = res.candidates.find(c => c.candidateId === 'cand_llm_clean');
            assert.ok(cleanCand.rootCauseAnalysis && cleanCand.expectedMetrics && cleanCand.regressionRisk && cleanCand.verificationCriteria.length > 0);

            const scrubbed = stripAnswerLeakage('expected_answer: Paris\nAIza1234567890abcdefghij12345');
            assert.ok(!scrubbed.includes('Paris') && !scrubbed.includes('AIza1234567890'));
            const report = budgetMgr.getReport();
            assert.strictEqual(report.byCategory.optimization.totalTokens, 640);
        } finally {
            cleanupDir(tmp);
        }
    });

    // TEST 2: Trigger Policy, Persistent Job State Recovery & Duplicate Suppression
    await runTest('2. Automatic TriggerPolicy, StateManager persistence & Scheduler crash recovery', async () => {
        const tmp = makeSandboxDir();
        try {
            const collector = new ExecutionTraceCollector(tmp);
            const triggerPolicy = new HarnessTriggerPolicy({ cooldownMs: 5000, experienceMilestoneStep: 5 });

            // Clean fast task must NOT trigger optimization
            const fastCleanDec = triggerPolicy.evaluate({
                mode: 'fast',
                complexityScore: 1,
                qualityScore: 95,
                verified: true,
                errors: []
            }, {});
            assert.strictEqual(fastCleanDec.trigger, false);
            assert.strictEqual(fastCleanDec.reason, 'trivial_fast_task_clean');

            // Benchmark trace must NOT auto-trigger recursive optimization
            const benchDec = triggerPolicy.evaluate({
                mode: 'adaptive',
                complexityScore: 3,
                qualityScore: 40,
                verified: false,
                isBenchmark: true
            }, {});
            assert.strictEqual(benchDec.trigger, false);

            // Unknown verification on non-trivial task MUST stay UNKNOWN (never VERIFIED / quality 88)
            const unknownTrace = collector.recordTrace({
                domain: 'research',
                mode: 'adaptive',
                complexityScore: 2,
                success: true,
                output: 'Completed claim without verifier pass'
            });
            assert.strictEqual(unknownTrace.taskCompleted, true);
            assert.strictEqual(unknownTrace.verificationStatus, 'UNKNOWN');
            assert.strictEqual(unknownTrace.evidenceVerified, false);
            assert.notStrictEqual(unknownTrace.qualityScore, 88, 'Task success alone must NEVER default qualityScore to 88!');
            const unkDec = triggerPolicy.evaluate(unknownTrace, {});
            assert.strictEqual(unkDec.trigger, true);
            assert.strictEqual(unkDec.reason, 'verification_status_unknown');

            // Real failure trace SHOULD trigger
            const failTrace = collector.recordTrace({
                domain: 'coding',
                mode: 'adaptive',
                complexityScore: 3,
                qualityScore: 55,
                verification: { passed: false },
                errors: ['Unit test failed']
            });
            assert.strictEqual(failTrace.verificationStatus, 'FAILED');
            assert.strictEqual(failTrace.evidenceVerified, false);
            const failDec = triggerPolicy.evaluate(failTrace, {});
            assert.strictEqual(failDec.trigger, true);

            // Experience milestone trigger (explicit VERIFIED trace)
            const expDec = triggerPolicy.evaluate({
                mode: 'adaptive',
                complexityScore: 2,
                qualityScore: 92,
                verification: { passed: true, score: 92 },
                errors: []
            }, {
                experienceCount: 15,
                lastOptimizedExperienceCount: 10
            });
            assert.strictEqual(expDec.trigger, true);
            assert.ok(expDec.reason.includes('experience_milestone_delta_5'));

            // Persistent crash-recovery simulation across two StateManager/Scheduler instances
            const sm1 = new HarnessOptimizationStateManager(tmp);
            const s1 = new BackgroundOptimizationScheduler({ optimizer: { runOptimizationCycle: async () => ({ success: true }) }, stateManager: sm1 });
            // Simulate a crashed mid-flight job directly persisted on disk
            const crashedJob = sm1.createJob({
                trace: { domain: 'coding', task: 'Fix bug', qualityScore: 50 },
                reason: 'simulated_crash'
            });
            sm1.transitionJob(crashedJob.optimizationRunId, 'PROBING');

            // Duplicate suppression test
            const sched1 = s1.schedule({ trace: { domain: 'web', task: 'Same task signature', qualityScore: 60 }, executor: async () => ({ success: true, output: 'ok', evidence: ['e'] }) });
            assert.strictEqual(sched1.scheduled, true);
            const schedDup = s1.schedule({ trace: { domain: 'web', task: 'Same task signature', qualityScore: 60 } });
            assert.strictEqual(schedDup.scheduled, false);
            assert.strictEqual(schedDup.reason, 'duplicate_optimization_suppressed');
            await s1.shutdown({ timeoutMs: 200 });

            // New scheduler instance after restart should detect & recover both crashed PROBING job + shutdown QUEUED job
            let recoveredRan = 0;
            const sm2 = new HarnessOptimizationStateManager(tmp);
            const recoverable = sm2.getRecoverableJobs({ includeDeadPidsOnly: false });
            assert.ok(recoverable.length >= 2, `Expected >=2 recoverable jobs, got ${recoverable.length}`);
            const s2 = new BackgroundOptimizationScheduler({
                optimizer: {
                    runOptimizationCycle: async () => {
                        recoveredRan++;
                        return { success: true, experimentStatus: 'VALID' };
                    }
                },
                stateManager: sm2
            });
            const resumedIds = s2.recoverInterruptedJobs({
                executor: async () => ({ success: true, output: 'recovered', evidence: ['ok'] })
            });
            assert.ok(resumedIds.includes(crashedJob.optimizationRunId));
            await new Promise(r => setTimeout(r, 120));
            assert.ok(recoveredRan >= 1, 'Recovered jobs must execute after restart');
            assert.strictEqual(sm2.getJob(crashedJob.optimizationRunId).status, 'COMPLETED');
            await s2.shutdown({ timeoutMs: 200 });
        } finally {
            cleanupDir(tmp);
        }
    });

    // TEST 3: Fair Isolated Pinned ProbeRunner & Invalidation Policy (model drift & asymmetric 429)
    await runTest('3. Fair ProbeRunner (interleaved order, strict model pin, invalidation on 429/drift)', async () => {
        const tmp = makeSandboxDir();
        try {
            const registry = new HarnessRegistry(tmp);
            const probeRunner = new HarnessProbeRunner({ registry, baseDir: tmp });
            const base = registry.getActiveSnapshot().components;
            const candA = {
                candidateId: 'cand_fair_a',
                components: {
                    ...base,
                    toolGuidance: { ...base.toolGuidance, hints: [...base.toolGuidance.hints, 'Verify before answering'] }
                }
            };
            const tasks = [
                { id: 't1', category: 'research', prompt: 'Look up metric X' },
                { id: 't2', category: 'coding', prompt: 'Write LRU cache' }
            ];

            // Verify interleaving: Baseline & cand_fair_a should NOT be purely block-grouped
            const orderLog = [];
            const fairOut = await probeRunner.probeMatrix({
                sessionId: 'fair_run_1',
                configs: [{ candidateId: 'baseline', components: base }, candA],
                tasks,
                controlInvariants: {
                    model: 'gemini-3.5-flash',
                    provider: 'gemini',
                    runsPerTask: 2,
                    seed: 'deterministic_v10_seed'
                },
                executor: async (iso, task, runIdx) => {
                    orderLog.push(iso.candidateId);
                    return {
                        success: true,
                        output: 'Verified metric X = 42 via https://en.wikipedia.org/wiki/Metric_X',
                        toolCalls: [{ name: 'WEB_SEARCH', success: true, resultSummary: 'metric X = 42' }],
                        evidence: ['metric X = 42 https://en.wikipedia.org/wiki/Metric_X'],
                        verification: { passed: true, score: 92 },
                        tokenUsage: { totalTokens: 450 },
                        latencyMs: 120,
                        modelUsed: iso.controlInvariants.model,
                        provider: iso.controlInvariants.provider
                    };
                }
            });

            assert.strictEqual(fairOut.experimentStatus, 'VALID');
            assert.strictEqual(fairOut.fairnessAudit.valid, true);
            assert.ok(fs.existsSync(fairOut.experimentPath), 'Reproducibility manifest must be saved');
            // Check interleaved order contains alternating switches, not just 4 baseline then 4 cand_fair_a
            const firstHalfHasCand = orderLog.slice(0, 4).includes('cand_fair_a');
            const secondHalfHasBase = orderLog.slice(4).includes('baseline');
            assert.ok(firstHalfHasCand && secondHalfHasBase, `Expected interleaved order, got: ${orderLog.join(',')}`);

            // Test Model Drift invalidation
            const driftOut = await probeRunner.probeMatrix({
                sessionId: 'drift_run',
                configs: [{ candidateId: 'baseline', components: base }, candA],
                tasks: [tasks[0]],
                controlInvariants: { model: 'gemini-3.5-flash', provider: 'gemini', runsPerTask: 2, maxRetries: 0 },
                executor: async (iso) => ({
                    success: true,
                    output: 'Done',
                    tokenUsage: { totalTokens: 200 },
                    latencyMs: 50,
                    modelUsed: iso.candidateId === 'baseline' ? 'gemini-2.5-flash-lite' : 'gemini-3.5-flash',
                    provider: 'gemini'
                })
            });
            assert.strictEqual(driftOut.experimentStatus, 'INVALID');
            assert.ok(driftOut.fairnessAudit.modelDriftCount > 0);

            // Test Asymmetric 429 invalidation (e.g. baseline gets hammered by 429 while cand succeeds)
            const quota429Out = await probeRunner.probeMatrix({
                sessionId: 'quota_asymmetric_run',
                configs: [{ candidateId: 'baseline', components: base }, candA],
                tasks: [tasks[0]],
                controlInvariants: { model: 'gemini-3.5-flash', provider: 'gemini', runsPerTask: 2, maxRetries: 0 },
                executor: async (iso) => {
                    if (iso.candidateId === 'baseline') {
                        return {
                            success: false,
                            output: '',
                            errors: ['HTTP 429 RESOURCE_EXHAUSTED'],
                            httpStatus: 429,
                            infraFailure: true,
                            modelUsed: 'gemini-3.5-flash',
                            provider: 'gemini'
                        };
                    }
                    return {
                        success: true,
                        output: 'Verified https://example.org/data metric X',
                        toolCalls: [{ name: 'WEB_SEARCH', success: true }],
                        modelUsed: 'gemini-3.5-flash',
                        provider: 'gemini',
                        tokenUsage: { totalTokens: 300 }
                    };
                }
            });
            assert.strictEqual(quota429Out.experimentStatus, 'INVALID');
            assert.strictEqual(quota429Out.fairnessAudit.valid, false);
        } finally {
            cleanupDir(tmp);
        }
    });

    // TEST 4: Pareto Composer & Multi-Objective Adoption (preventing composed < best single & token bloat)
    await runTest('4. Pareto Composer & AdoptionManager block token-bloated composition and rollback cleanly', async () => {
        const tmp = makeSandboxDir();
        try {
            const registry = new HarnessRegistry(tmp);
            const evaluator = new HarnessEvaluator(tmp, { registry });
            const composer = new HarnessComposer({ registry, evaluator });
            const adoptionMgr = new HarnessAdoptionManager({ registry, evaluator });
            const base = registry.getActiveSnapshot().components;

            const fakePairsBase = [
                {
                    task: { id: 'c1', category: 'coding', prompt: 'Implement LRU Cache with tests', requiresCodeBlock: true },
                    executionResult: {
                        success: true,
                        output: '```js\nclass LRUCache { get(k){} put(k,v){} }\n```',
                        toolCalls: [],
                        evidence: [],
                        verification: { passed: true, score: 74 },
                        tokenUsage: { totalTokens: 1200 },
                        latencyMs: 300
                    }
                },
                {
                    task: { id: 'c2', category: 'coding', prompt: 'Fix parser edge case', requiresCodeBlock: true },
                    executionResult: {
                        success: true,
                        output: 'Fixed parser edge case.',
                        toolCalls: [{ name: 'RUN_CODE', success: true, resultSummary: '1 test passed' }],
                        evidence: ['1 test passed'],
                        verification: { passed: true, score: 78 },
                        tokenUsage: { totalTokens: 1100 },
                        latencyMs: 280
                    }
                }
            ];

            const fakePairsCodingLean = [
                {
                    task: fakePairsBase[0].task,
                    executionResult: {
                        success: true,
                        output: '```js\nclass LRUCache { constructor(c){this.c=c} get(k){return -1} put(k,v){} }\n// tests passed\n```\ncomplexity O(1)',
                        toolCalls: [{ name: 'RUN_CODE', success: true, resultSummary: 'All 5 LRUCache assertions passed' }],
                        evidence: ['All 5 LRUCache assertions passed'],
                        verification: { passed: true, score: 96 },
                        tokenUsage: { totalTokens: 1250 },
                        latencyMs: 290
                    }
                },
                {
                    task: fakePairsBase[1].task,
                    executionResult: {
                        success: true,
                        output: '```js\nfunction parse(s){return s.trim()}\n``` All parser edge-case assertions passed.',
                        toolCalls: [{ name: 'RUN_CODE', success: true, resultSummary: 'All parser edge-case assertions passed' }],
                        evidence: ['All parser edge-case assertions passed'],
                        verification: { passed: true, score: 95 },
                        tokenUsage: { totalTokens: 1150 },
                        latencyMs: 260
                    }
                }
            ];

            const fakePairsBloated = fakePairsCodingLean.map(p => ({
                ...p,
                executionResult: {
                    ...p.executionResult,
                    verification: { passed: true, score: 94 },
                    tokenUsage: { totalTokens: 2900 }, // > 2.3x baseline!
                    latencyMs: 800
                }
            }));

            const mkRuns = (pairs) => [
                ...pairs.map(p => ({ ...p, runIndex: 0 })),
                ...pairs.map(p => ({ ...p, runIndex: 1 }))
            ];
            const baseEval = await evaluator.evaluateBatch(mkRuns(fakePairsBase), { experimentValid: true });
            const leanEval = await evaluator.evaluateBatch(mkRuns(fakePairsCodingLean), { experimentValid: true });
            const bloatEval = await evaluator.evaluateBatch(mkRuns(fakePairsBloated), { experimentValid: true });

            const candLean = {
                candidateId: 'cand_coding_lean',
                scope: 'domain',
                domain: 'coding',
                rationale: 'Targeted RUN_CODE verification hint without token bloat',
                edits: { toolGuidance: { appendHints: ['Run edge-case tests via RUN_CODE before completing coding task.'] } },
                components: { ...base, toolGuidance: { ...base.toolGuidance, hints: [...base.toolGuidance.hints, 'Run edge-case tests via RUN_CODE before completing coding task.'] } }
            };
            const candBloated = {
                candidateId: 'cand_token_bloat',
                scope: 'general',
                rationale: 'Verbose multi-stage reflection prompt',
                edits: { systemPrompts: { criticAppendix: 'Repeat entire step trace twice and output long checklists.' } },
                components: { ...base, systemPrompts: { ...base.systemPrompts, criticAppendix: 'Repeat entire step trace twice and output long checklists.' } }
            };

            const compRes = composer.compose(registry.getActiveSnapshot(), baseEval, [
                { candidate: candLean, evalReport: leanEval },
                { candidate: candBloated, evalReport: bloatEval }
            ]);
            assert.ok(Array.isArray(compRes.composedVariants) && compRes.composedVariants.length >= 1, 'Composer should return Pareto-aware variant(s)');
            const allWarnings = compRes.composedVariants.flatMap(v => v.sideEffectWarnings || []).concat(compRes.sideEffectWarnings || []);
            assert.ok(allWarnings.some(w => w.type === 'token_cost_inflation'), 'Composer must detect token cost inflation warning');

            // Invalid experiment MUST be blocked regardless of score
            const invalidEval = { ...leanEval, experimentValid: false };
            const rejInvalid = adoptionMgr.evaluateAndAdopt({
                baselineReport: baseEval,
                candidateReport: invalidEval,
                candidateComponents: candLean.components,
                rationale: 'Should fail validity gate'
            });
            assert.strictEqual(rejInvalid.adopted, false);

            // Rank & Select best multi-objective candidate: cand_token_bloat must be disqualified by maxTokenInflationRatio
            const adoptChoice = adoptionMgr.selectAndAdoptBest(baseEval, [
                { candidate: candBloated, evalReport: bloatEval },
                { candidate: candLean, evalReport: leanEval }
            ]);
            assert.strictEqual(adoptChoice.adopted, true);
            assert.strictEqual(adoptChoice.selectedCandidateId, 'cand_coding_lean', 'Pareto selection must pick lean winner over token-bloated candidate!');
            const bloatedSummary = adoptChoice.paretoSummary.find(p => p.candidateId === 'cand_token_bloat');
            assert.strictEqual(bloatedSummary.eligible, false, '2.3x token inflation candidate must fail multi-objective eligibility');

            // Auto-rollback verification on post-adoption regression
            const beforeRollback = registry.getActiveSnapshot().version;
            assert.notStrictEqual(beforeRollback, 'v1.0.0');
            const rb = adoptionMgr.checkAndRollbackOnRegression({ meanWeightedScore: 50, disqualified: false }, leanEval, 2.0);
            assert.strictEqual(rb.rolledBack, true);
            assert.strictEqual(registry.getActiveSnapshot().version, 'v1.0.0');
        } finally {
            cleanupDir(tmp);
        }
    });

    // TEST 5: 7-Axis Modality-Aware EvidenceQualityAssessor & Elimination of 0.40 Bug
    await runTest('5. 7-Axis Modality-Aware EvidenceQualityAssessor & IndependentVerifier alignment', async () => {
        const tmp = makeSandboxDir();
        try {
            // Create a real temp JSON artifact on disk for file_creation modality
            const artPath = path.join(tmp, 'report.json');
            fs.writeFileSync(artPath, JSON.stringify({ status: 'verified', items: [1, 2, 3] }), 'utf8');

            const realVerifier = new IndependentVerifier(tmp);
            const evaluator = new HarnessEvaluator(tmp, { verifier: realVerifier });

            // Check 6 modalities
            assert.strictEqual(EvidenceQualityAssessor.classifyTaskModality({ prompt: 'Create report.json on disk' }), 'file_creation');
            assert.strictEqual(EvidenceQualityAssessor.classifyTaskModality({ prompt: 'Implement LRUCache class in JS' }), 'coding');
            assert.strictEqual(EvidenceQualityAssessor.classifyTaskModality({ prompt: 'Calculate probability median equation' }), 'computational');
            assert.strictEqual(EvidenceQualityAssessor.classifyTaskModality({ prompt: 'Cite DOI and quoted text from the paper' }), 'external_citation');
            assert.strictEqual(EvidenceQualityAssessor.classifyTaskModality({ prompt: 'Browse Wikipedia URL for CEO history' }), 'web_research');

            // Strong web_research result
            const goodWeb = await EvidenceQualityAssessor.assess({
                task: { prompt: 'Find exact UNESCO designation year from Wikipedia URL' },
                executionResult: {
                    success: true,
                    output: 'According to https://en.wikipedia.org/wiki/UNESCO_Site, the site was designated in 1994.',
                    toolCalls: [{ name: 'WEB_SEARCH', success: true, resultSummary: 'designated in 1994 UNESCO_Site' }],
                    evidence: ['https://en.wikipedia.org/wiki/UNESCO_Site designated in 1994'],
                    verification: { passed: true, score: 94 }
                }
            });
            assert.ok(goodWeb.score >= 0.78 && goodWeb.verified === true, `Expected strong web score >= 0.78, got ${goodWeb.score}`);
            assert.strictEqual(Object.keys(goodWeb.axes).length, 7);

            // Fake citation & refusal must score low
            const badCite = await EvidenceQualityAssessor.assess({
                task: { prompt: 'Cite primary DOI for compound X' },
                executionResult: {
                    success: true,
                    output: 'I cannot verify this claim; see https://mock-url.example/paper1',
                    toolCalls: [],
                    evidence: [],
                    errors: ['No source retrieved']
                }
            });
            assert.ok(badCite.score <= 0.45 && badCite.verified === false, `Fake URL / refusal should score <= 0.45, got ${badCite.score}`);

            // Disk artifact assessment
            const goodFile = await EvidenceQualityAssessor.assess({
                task: { prompt: 'Save report.json on disk', requireArtifactOnDisk: true },
                executionResult: {
                    success: true,
                    output: `Saved report.json with verified items to ${artPath}`,
                    artifactPaths: [artPath],
                    toolCalls: [{ name: 'WRITE_FILE', success: true, resultSummary: 'Wrote report.json' }],
                    evidence: ['report.json verified']
                }
            });
            assert.ok(goodFile.score >= 0.75 && goodFile.verified === true, `File creation should score >= 0.75, got ${goodFile.score}`);

            // Ensure HarnessEvaluator no longer outputs fixed 0.40 on verified runs!
            const evalRes = await evaluator.evaluateExecution(
                { id: 'ev1', category: 'coding', prompt: 'Implement LRUCache class with get and put assertions in JS', requiresCodeBlock: true },
                {
                    success: true,
                    output: '```js\nclass LRUCache { constructor(cap) { this.cap = cap; this.map = new Map(); } get(k) { return this.map.get(k) ?? -1; } put(k,v) { this.map.set(k,v); } }\nconst cache = new LRUCache(2); cache.put(1, 10);\nconsole.assert(cache.get(1) === 10);\n```\nAll unit tests passed via RUN_CODE with O(1) lookup.',
                    toolCalls: [{ name: 'RUN_CODE', success: true, resultSummary: 'LRUCache get/put assertions passed' }],
                    evidence: ['LRUCache get/put assertions passed'],
                    tokenUsage: { totalTokens: 500 },
                    latencyMs: 250
                }
            );
            assert.ok(evalRes.dimensions.evidenceVerification > 0.75, `EvidenceVerification bug (0.40) regression! Got ${evalRes.dimensions.evidenceVerification}`);
            assert.strictEqual(evalRes.evidenceAudit.modality, 'coding');
        } finally {
            cleanupDir(tmp);
        }
    });

    // TEST 6: TokenBudgetManager Separated Accounting & Compression
    await runTest('6. TokenBudgetManager separated accounting, caps, routing & compression', async () => {
        const tmp = makeSandboxDir();
        try {
            const tbm = new TokenBudgetManager(tmp, { optimizationHourlyCap: 2000, optimizationDailyCap: 5000 });
            tbm.record({ category: 'execution', model: 'gemini-3.5-flash', totalTokens: 1000, latencyMs: 400, success: true, verified: true });
            tbm.record({ category: 'verification', model: 'gemini-3.5-flash', totalTokens: 200, latencyMs: 100, success: true, verified: true });
            tbm.record({ category: 'optimization', model: 'gemini-3.5-flash-lite', totalTokens: 1500, latencyMs: 300, success: true });
            tbm.record({ category: 'benchmark', model: 'gemini-3.5-flash', totalTokens: 9000, latencyMs: 1000, success: true });

            const rep = tbm.getReport();
            assert.strictEqual(rep.normalExecutionSummary.totalTasks, 1);
            assert.strictEqual(rep.normalExecutionSummary.verifiedTasks, 1);
            assert.strictEqual(rep.byCategory.benchmark.totalTokens, 9000);
            assert.ok(rep.normalExecutionSummary.tokensPerSuccessfulTask === 1000, 'Benchmark tokens must NOT contaminate normalExecutionSummary!');
            assert.ok(rep.normalExecutionSummary.costPerVerifiedTaskUsd > 0);
            assert.strictEqual(tbm.canSpendOptimizationTokens(800).allowed, false, 'Hourly cap (2000) should block spending 1500 + 800');

            const fastPick = TokenBudgetManager.selectModelByDifficulty({ complexityScore: 1, mode: 'fast' });
            const hardPick = TokenBudgetManager.selectModelByDifficulty({ complexityScore: 4, mode: 'autonomous', requiresDeepReasoning: true });
            const routerPick = TokenBudgetManager.selectModelByDifficulty({
                complexityScore: 4,
                mode: 'autonomous',
                requiresDeepReasoning: true,
                modelRouter: { resolveModel: () => 'gemini-3.5-flash' }
            });
            assert.strictEqual(fastPick.tier, 'FAST');
            assert.ok(['STANDARD', 'REASONING', 'AUTONOMOUS', 'REASONING_OR_STANDARD'].includes(hardPick.tier));
            assert.strictEqual(routerPick.tier, 'REASONING_OR_STANDARD');

            const huge = 'HEADER ROW\n' + 'noise line '.repeat(400) + '\nTotal revenue = 12345.67 USD\n' + 'more noise '.repeat(400) + '\nEND FOOTER';
            const comp = TokenBudgetManager.compressToolResult(huge, 1200);
            assert.strictEqual(comp.compressed, true);
            assert.ok(comp.text.includes('HEADER ROW') && comp.text.includes('Total revenue = 12345.67 USD') && comp.text.includes('END FOOTER'));
            assert.ok(comp.text.length <= 1350);
        } finally {
            cleanupDir(tmp);
        }
    });

    // TEST 7: HarnessReflection Pattern Detection, Quarantine, Consolidation & PID-Safe Locks
    await runTest('7. HarnessReflection quarantine/consolidation & concurrent PID-safe locking', async () => {
        const tmp = makeSandboxDir();
        try {
            const refl = new HarnessReflection(tmp);
            const patterns = refl.detectRecurringFailurePatterns([
                { domain: 'research', qualityScore: 55, verification: { verified: false }, toolCalls: [] },
                { domain: 'research', qualityScore: 60, verification: { verified: false }, toolCalls: [] }
            ]);
            assert.ok(patterns.some(p => p.pattern === 'verification_deficit' && p.count >= 2));

            // Adopted entry then quarantine -> recommendImprovementsFromHistory must skip quarantined version
            refl.recordOptimizationOutcome({
                domain: 'coding',
                cue: 'verification_deficit',
                lesson: 'Add RUN_CODE verification hint for coding',
                evidence: 'Verified delta +8.0 across 2 runs',
                adopted: true,
                adoptedVersion: 'v1.0.2',
                metricsDelta: { weightedDelta: 8 }
            });
            assert.strictEqual(refl.recommendImprovementsFromHistory('coding', ['verification_deficit']).length, 1);
            refl.quarantineHarness('v1.0.2', 'Regressed holdout pass rate');
            assert.strictEqual(refl.recommendImprovementsFromHistory('coding', ['verification_deficit']).length, 0);

            // Repeated rejected entries consolidate cleanly
            for (let i = 0; i < 4; i++) {
                refl.recordOptimizationOutcome({
                    domain: 'general',
                    cue: 'sig_dup',
                    lesson: 'Duplicate rejected lesson',
                    evidence: 'Probe delta -1.2',
                    adopted: false,
                    rejectedReasons: ['No improvement']
                });
            }
            const cons = refl.consolidateAndPrune();
            assert.ok(cons.afterCount <= cons.beforeCount);
            const consolidated = refl.getOptimizationHistory().find(e => e.cue === 'sig_dup');
            assert.strictEqual(consolidated.repeatCount, 4);

            // Concurrent cross-process-style file locking
            const lockFile = path.join(tmp, 'test.lock');
            const counterFile = path.join(tmp, 'counter.json');
            fs.writeFileSync(counterFile, JSON.stringify({ n: 0 }), 'utf8');
            await Promise.all(Array.from({ length: 10 }, () => withProcessFileLock(lockFile, async () => {
                const d = JSON.parse(fs.readFileSync(counterFile, 'utf8'));
                await new Promise(r => setTimeout(r, 8));
                d.n += 1;
                fs.writeFileSync(counterFile, JSON.stringify(d), 'utf8');
            })));
            assert.strictEqual(JSON.parse(fs.readFileSync(counterFile, 'utf8')).n, 10);
        } finally {
            cleanupDir(tmp);
        }
    });

    // TEST 8: GAIA Integrity, Phase 6 JSON-LD Parser & 49-Entry experiences.json Preservation
    await runTest('8. GAIA split hygiene, scoring.py untouched, JSON-LD extraction & 49 experiences preserved', async () => {
        const expPath = path.resolve(__dirname, '..', 'memory', 'experiences.json');
        assert.ok(fs.existsSync(expPath), 'memory/experiences.json must exist');
        const exps = JSON.parse(fs.readFileSync(expPath, 'utf8'));
        assert.strictEqual(exps.length, 49, `memory/experiences.json must preserve all 49 entries, found ${exps.length}`);

        const splitPath = path.resolve(__dirname, '..', 'benchmarks', 'gaia', 'data', 'v10_answer_free_splits.json');
        assert.ok(fs.existsSync(splitPath), 'v10_answer_free_splits.json must exist');
        const splitRaw = fs.readFileSync(splitPath, 'utf8');
        assert.ok(!/"(?:ground_truth|expected_answer|Final answer)"\s*:/.test(splitRaw), 'Answer-free splits must never leak ground truth!');

        const scoringPath = path.resolve(__dirname, '..', 'benchmarks', 'gaia', 'runner', 'scoring.py');
        const scoringTxt = fs.readFileSync(scoringPath, 'utf8');
        assert.ok(scoringTxt.includes('def compare_answers') && scoringTxt.includes('def extract_final_answer'));

        // JSON-LD extraction test
        const html = `<html><head>
            <script type="application/ld+json">
            {"@context":"https://schema.org","@type":"ScholarlyArticle","headline":"Thermal Properties of R-12","datePublished":"2024-03-10","author":{"name":"Dr. Ada Lovelace"}}
            </script></head><body><p>Body</p></body></html>`;
        const jsonLd = webReader.extractJsonLdSummary(html);
        assert.ok(jsonLd.includes('ScholarlyArticle') && jsonLd.includes('Thermal Properties of R-12') && jsonLd.includes('2024-03-10'));
        assert.ok(typeof webReader.fetchPubChemStructured === 'function' && typeof webReader.fetchOrcidStructured === 'function');

        // SkillLibrary integrity check (passes repo root baseDir, not memory/skills)
        const skillLib = new SkillLibrary(path.resolve(__dirname, '..'));
        const skills = skillLib.listSkills();
        assert.ok(Array.isArray(skills) && skills.length >= 0, 'SkillLibrary should list skills cleanly');
    });

    console.log('\n===============================================================');
    console.log(`🏁 FINAL TEST SCORE: ${passedTests}/${totalTests} TESTS PASSED`);
    console.log('===============================================================');
    process.exit(passedTests === totalTests ? 0 : 1);
}

main().catch(err => {
    console.error('Fatal V10 suite error:', err);
    process.exit(1);
});
