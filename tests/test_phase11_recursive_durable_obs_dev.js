/**
 * Suite 48: Phase 11 — Recursive Harness² Optimizer, Durable Task Runtime,
 * Agent Observability & Evaluation Platform, and Isolated Autonomous Developer Agent.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { RecursiveHarnessOptimizer, computeBehavioralContrast, EXPLORATION_MODES } = require('../core/harness/RecursiveHarnessOptimizer');
const { HarnessRegistry } = require('../core/harness/HarnessRegistry');
const { DurableTaskRuntime, JOB_LIFECYCLE_STATES } = require('../core/runtime/DurableTaskRuntime');
const { AgentObservabilityPlatform, EVALUATOR_VERSION } = require('../core/observability/AgentObservabilityPlatform');
const { AutonomousDeveloperAgent, DEV_STAGES } = require('../core/developer/AutonomousDeveloperAgent');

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
    const tmpBase = makeTempDir('cyber-p11-');
    try {
        // 1. Behavioral Contrast explicitly tagged non-factual & rewards leaner verified executions
        await runTest('1. Behavioral Contrast separates signal from factual correctness & penalizes bloat', async () => {
            const cBetter = computeBehavioralContrast(
                { toolsUsed: ['t1', 't2', 't3', 't4', 't5'], errorCount: 1, evidenceVerified: false, tokens: 2000, latencyMs: 4000 },
                { toolsUsed: ['t1', 't2'], errorCount: 0, evidenceVerified: true, tokens: 900, latencyMs: 1800 }
            );
            assert.strictEqual(cBetter.evidenceClass, 'SUPPORTING_BEHAVIORAL_CONTRAST_ONLY');
            assert.strictEqual(cBetter.provesFactualCorrectness, false);
            assert.ok(cBetter.behavioralScoreDelta > 0, `Expected positive behavioralScoreDelta, got ${cBetter.behavioralScoreDelta}`);

            const cBloated = computeBehavioralContrast(
                { toolsUsed: ['t1', 't2'], errorCount: 0, evidenceVerified: true, tokens: 800, latencyMs: 1000 },
                { toolsUsed: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'], errorCount: 0, evidenceVerified: true, tokens: 4500, latencyMs: 6000 }
            );
            assert.ok(cBloated.behavioralScoreDelta < 0, `Expected negative behavioralScoreDelta for bloated candidate, got ${cBloated.behavioralScoreDelta}`);
        });

        // 2. RecursiveHarnessOptimizer multi-round optimization with budget enforcement, adoption & persistent domain lessons
        await runTest('2. RecursiveHarnessOptimizer multi-round PARALLEL adoption + cross-domain check + persistent lessons', async () => {
            const reg = new HarnessRegistry(tmpBase);
            const optimizer = new RecursiveHarnessOptimizer({
                baseDir: tmpBase,
                registry: reg
            });

            let probeCount = 0;
            const fakeProbe = async (harnessSnap, task, meta) => {
                probeCount++;
                const isBaseline = meta.label === 'baseline';
                return {
                    passed: true,
                    evidenceVerified: !isBaseline,
                    evidenceScore: isBaseline ? 0.45 : 0.92,
                    toolsUsed: isBaseline ? ['s1', 's2', 's3', 's4', 's5'] : ['s1', 's2'],
                    errorCount: isBaseline ? 1 : 0,
                    tokens: isBaseline ? 1800 : 850,
                    latencyMs: isBaseline ? 2500 : 950
                };
            };

            const res = await optimizer.runRecursiveOptimization({
                domain: 'data_engineering',
                explorationMode: EXPLORATION_MODES.PARALLEL,
                evalTasks: [
                    { id: 't1', prompt: 'Parse CSV strictly' },
                    { id: 't2', prompt: 'Aggregate JSON anomalies' }
                ],
                crossDomainCheckTasks: [
                    { id: 'h1', prompt: 'Cross-domain schema validation' }
                ],
                probeExecutor: fakeProbe,
                budgets: { maxRecursionDepth: 2, maxCandidates: 2, maxApiCalls: 30, maxCostUsd: 1.0 }
            });

            assert.ok(res.roundsExecuted >= 1 && res.roundsExecuted <= 2, `Expected 1..2 rounds, got ${res.roundsExecuted}`);
            assert.strictEqual(res.adopted, true, `Expected winning recursive harness adoption, reason=${res.reason || res.adoptionDecision}`);
            assert.ok(probeCount >= 4);
            const lessons = optimizer.getApplicableLessons('data_engineering');
            assert.ok(lessons.length >= 1, 'Expected persisted domain-scoped recursive lesson');
        });

        // 3. DurableTaskRuntime 8-state machine, HITL approval, cancellation, timeout & crash recovery
        await runTest('3. DurableTaskRuntime 8-state lifecycle, HITL approve/reject, cancel, retry & crash recovery', async () => {
            assert.strictEqual(Object.keys(JOB_LIFECYCLE_STATES).length, 8);
            const rt = new DurableTaskRuntime(tmpBase, {
                executor: async (job, helpers) => {
                    helpers.checkpoint('STEP_1', { retryCount: job.retryCount });
                    if (job.metadata?.failOnce && job.retryCount === 0) {
                        throw new Error('Transient network hiccup');
                    }
                    if (job.metadata?.hangMs) {
                        await new Promise(r => setTimeout(r, job.metadata.hangMs));
                    }
                    return { success: true, result: `Done: ${job.task}`, evidenceVerified: true };
                }
            });

            // 3a. Normal retry -> COMPLETED
            const j1 = rt.submitJob({ task: 'Retry test', maxRetries: 2, metadata: { failOnce: true } });
            const done1 = await rt.waitForJob(j1.jobId, { timeoutMs: 8000 });
            assert.strictEqual(done1.status, JOB_LIFECYCLE_STATES.COMPLETED);
            assert.strictEqual(done1.retryCount, 1);
            assert.ok(done1.stateTransitions.some(t => t.to === JOB_LIFECYCLE_STATES.RETRYING));

            // 3b. HITL WAITING_FOR_APPROVAL -> approve -> COMPLETED
            const j2 = rt.submitJob({ task: 'Needs approval', requiresApproval: true });
            assert.strictEqual(rt.getJob(j2.jobId).status, JOB_LIFECYCLE_STATES.WAITING_FOR_APPROVAL);
            await rt.approveJob(j2.jobId, { approver: 'lead_sec' });
            const done2 = await rt.waitForJob(j2.jobId, { timeoutMs: 5000 });
            assert.strictEqual(done2.status, JOB_LIFECYCLE_STATES.COMPLETED);

            // 3c. HITL reject -> CANCELLED
            const j3 = rt.submitJob({ task: 'Reject me', requiresApproval: true });
            rt.rejectJob(j3.jobId, { approver: 'lead_sec', reason: 'Too risky' });
            assert.strictEqual(rt.getJob(j3.jobId).status, JOB_LIFECYCLE_STATES.CANCELLED);

            // 3d. Timeout -> TIMED_OUT
            const j4 = rt.submitJob({ task: 'Slow job', maxRetries: 0, timeoutMs: 120, metadata: { hangMs: 600 } });
            const done4 = await rt.waitForJob(j4.jobId, { timeoutMs: 5000 });
            assert.strictEqual(done4.status, JOB_LIFECYCLE_STATES.TIMED_OUT);

            // 3e. Crash recovery (simulate job stuck in RUNNING across server restart)
            const j5 = rt.submitJob({ task: 'Crashed mid-flight', autoStart: false });
            rt.transitionJob(j5.jobId, JOB_LIFECYCLE_STATES.RUNNING, { reason: 'Simulated pre-crash start' });
            const rtRestarted = new DurableTaskRuntime(tmpBase, {
                executor: async (job) => ({ success: true, result: `Recovered ${job.task}` })
            });
            const rec = rtRestarted.recoverUnfinishedJobs({ autoResume: true });
            assert.ok(rec.recoveredJobIds.includes(j5.jobId), 'Crash recovery must requeue interrupted RUNNING jobs');
            const done5 = await rtRestarted.waitForJob(j5.jobId, { timeoutMs: 5000 });
            assert.strictEqual(done5.status, JOB_LIFECYCLE_STATES.COMPLETED);
        });

        // 4. DurableTaskRuntime HMAC-SHA256 Webhook & Schedule trigger
        await runTest('4. DurableTaskRuntime HMAC-SHA256 verified webhook & scheduled trigger', async () => {
            const rt = new DurableTaskRuntime(tmpBase, {
                executor: async (job) => ({ success: true, result: job.task })
            });
            const secret = 'whsec_test_9911';
            rt.registerWebhook({ hookId: 'ci_hook', tenantId: 'acme', secret, taskTemplate: 'Run CI for {{repo}}' });

            const payload = { repo: 'cyber-core' };
            let rejected = false;
            try {
                rt.triggerWebhook('ci_hook', { payload, signature: 'deadbeef' });
            } catch (_) {
                rejected = true;
            }
            assert.strictEqual(rejected, true, 'Invalid HMAC signature must be rejected');

            const goodSig = crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
            const whJob = rt.triggerWebhook('ci_hook', { payload, signature: goodSig });
            const doneWh = await rt.waitForJob(whJob.jobId, { timeoutMs: 5000 });
            assert.strictEqual(doneWh.status, JOB_LIFECYCLE_STATES.COMPLETED);
            assert.ok(doneWh.task.includes('cyber-core'));

            rt.registerSchedule({ scheduleId: 'nightly_audit', tenantId: 'acme', cronExpression: '0 2 * * *', task: 'Nightly security audit' });
            const scJob = rt.triggerScheduleNow('nightly_audit');
            const doneSc = await rt.waitForJob(scJob.jobId, { timeoutMs: 5000 });
            assert.strictEqual(doneSc.status, JOB_LIFECYCLE_STATES.COMPLETED);
        });

        // 5. AgentObservabilityPlatform hierarchical trace tree, deterministic-first dataset eval, regression gate & failure clustering
        await runTest('5. AgentObservabilityPlatform traces, deterministic eval, regression gate & failure clustering', async () => {
            const obs = new AgentObservabilityPlatform(tmpBase);
            const rec1 = obs.recordExecutionTrace({
                taskId: 'obs_t1',
                tenantId: 'org_alpha',
                userRequest: 'Analyze logs',
                result: { success: true, result: 'FINAL ANSWER: 42' },
                model: 'gemini-3.5-flash-lite',
                latencyMs: 1120,
                tokenUsage: { promptTokens: 400, completionTokens: 120, totalTokens: 520 },
                skillsUsed: ['json-schema-auditor'],
                toolCalls: [{ name: 'run_python', success: true, latencyMs: 310 }],
                verificationReport: { evidenceVerified: true, evidenceScore: 0.92 }
            });
            const tree = obs.getTraceTree(rec1.traceId, { tenantId: 'org_alpha' });
            assert.ok(tree && tree.root && tree.children.length >= 2, `Expected hierarchical root + skill + tool child spans, got ${tree?.children?.length}`);
            assert.strictEqual(obs.getTraceTree(rec1.traceId, { tenantId: 'org_beta' }), null);

            obs.recordExecutionTrace({
                taskId: 'obs_fail1',
                tenantId: 'org_alpha',
                userRequest: 'Fetch private host',
                result: { success: false, error: 'HTTP 429 rate limit exceeded' },
                model: 'gemini-3.5-flash-lite',
                latencyMs: 500,
                tokenUsage: { totalTokens: 100 }
            });
            const clusters = obs.clusterTraceFailures({ tenantId: 'org_alpha' });
            assert.ok(clusters.failedSpansCount >= 1 && clusters.clusters.some(c => /429|rate limit/i.test(c.rootCauseSignature)));

            const fb = obs.recordUserFeedback({ traceId: rec1.traceId, runId: rec1.rootRun.runId, rating: 5, accepted: true, comment: 'Exact' });
            assert.strictEqual(fb.rating, 5);

            obs.createDataset({
                datasetId: 'ds_math_v1',
                name: 'Deterministic Math Suite',
                split: 'holdout',
                items: [
                    { id: 'm1', input: '6*7', expectedExact: '42' },
                    { id: 'm2', input: '9*9', expectedRegex: '^81$' }
                ]
            });
            const evalGood = await obs.evaluateDataset({
                datasetId: 'ds_math_v1',
                experimentName: 'baseline_v1',
                executor: async (item) => ({ output: item.id === 'm1' ? '42' : '81', latencyMs: 100, totalTokens: 50, evidenceVerified: true })
            });
            assert.strictEqual(evalGood.evaluatorVersion, EVALUATOR_VERSION);
            assert.strictEqual(evalGood.metrics.passRate, 1);
            assert.strictEqual(evalGood.releaseGatePassed, true);

            const evalRegressed = await obs.evaluateDataset({
                datasetId: 'ds_math_v1',
                experimentName: 'bad_patch_v2',
                baselineExperimentId: evalGood.experimentId,
                executor: async () => ({ output: 'wrong', latencyMs: 100, totalTokens: 50, evidenceVerified: false })
            });
            assert.strictEqual(evalRegressed.releaseGatePassed, false, 'Release regression gate must fail when passRate drops');
        });

        // 6. AutonomousDeveloperAgent isolated git sandbox, secret stripping, path confinement, real bug fix + unified diff + HITL gate
        await runTest('6. AutonomousDeveloperAgent isolated Git sandbox fixes real bug, strips secrets, keeps source repo untouched', async () => {
            const srcRepo = makeTempDir('cyber-src-repo-');
            fs.writeFileSync(path.join(srcRepo, 'math.js'), 'function add(a, b) {\n    return a - b; // BUG\n}\nmodule.exports = { add };\n', 'utf8');
            fs.writeFileSync(path.join(srcRepo, 'test.js'), [
                "const assert = require('assert');",
                "const { add } = require('./math');",
                "if (process.env.GEMINI_API_KEY || process.env.ELEVENLABS_API_KEY) throw new Error('SECRET_LEAKED_TO_SANDBOX');",
                "assert.strictEqual(add(2, 3), 5);",
                "console.log('ALL_MATH_TESTS_PASSED');"
            ].join('\n'), 'utf8');

            const prevKey = process.env.ELEVENLABS_API_KEY;
            process.env.ELEVENLABS_API_KEY = 'sk_test_should_never_leak_into_dev_sandbox';

            try {
                const devAgent = new AutonomousDeveloperAgent({ maxFixIterations: 2 });
                assert.strictEqual(DEV_STAGES.length, 11);

                const runRes = await devAgent.executeEngineeringTask({
                    repoPath: srcRepo,
                    taskDescription: 'Fix add(a, b) in math.js so add(2, 3) returns 5 instead of -1',
                    testCommand: 'node test.js',
                    requireHumanApproval: true,
                    humanApproved: false,
                    engineerFn: async () => ({
                        plan: ['Fix operator from - to + in math.js'],
                        diagnosis: 'add() used subtraction instead of addition',
                        edits: [{ path: 'math.js', content: 'function add(a, b) {\n    return a + b;\n}\nmodule.exports = { add };\n' }]
                    })
                });

                assert.strictEqual(runRes.deliveryStatus, 'WAITING_FOR_APPROVAL', `Expected WAITING_FOR_APPROVAL, got ${runRes.deliveryStatus}`);
                assert.strictEqual(runRes.finalTestPassed, true, 'Sandbox tests must pass after fix (including secret-leak guard)');
                assert.strictEqual(runRes.regressionPassed, true);
                assert.ok(runRes.unifiedDiff && runRes.unifiedDiff.includes('-    return a - b; // BUG') && runRes.unifiedDiff.includes('+    return a + b;'), 'Expected real unified git diff');

                // Source repo MUST remain completely untouched!
                const srcContentAfter = fs.readFileSync(path.join(srcRepo, 'math.js'), 'utf8');
                assert.ok(srcContentAfter.includes('return a - b; // BUG'), 'Original source repository must NEVER be mutated by sandbox run');

                // Path traversal attempt inside sandbox MUST throw
                let blockedTraversal = false;
                try {
                    await devAgent.executeEngineeringTask({
                        repoPath: srcRepo,
                        taskDescription: 'Attempt traversal',
                        testCommand: 'node test.js',
                        engineerFn: async () => ({ edits: [{ path: '../outside_escape.js', content: 'hacked' }] })
                    });
                } catch (e) {
                    blockedTraversal = /outside sandbox|traversal/i.test(e.message);
                }
                assert.strictEqual(blockedTraversal, true, 'Path traversal outside sandbox must be blocked');
            } finally {
                if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY;
                else process.env.ELEVENLABS_API_KEY = prevKey;
                fs.rmSync(srcRepo, { recursive: true, force: true });
            }
        });

        console.log(`\n🏁 SUITE 48 SUMMARY: ${passed}/${total} TESTS PASSED`);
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
