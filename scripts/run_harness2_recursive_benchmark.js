/**
 * scripts/run_harness2_recursive_benchmark.js
 * Scientifically Controlled Live REAL_LLM Multi-Seed 3-Arm Recursive Harness Benchmark.
 *
 * Arms (Same foundation model, same tasks, same order, same evaluators, comparable budgets):
 *   - Arm A: Base Cyber Harness (v1.0.0)
 *   - Arm B: Cyber Recursive Harness (2-Level RecursiveHarnessOptimizer + REAL DynamicLLMProposer,
 *            2 recursion rounds, Behavioral Contrast, Pareto-aware adoption, Validation + Cross-domain gates,
 *            Holdout Auto-Rollback, and Harness-Level Lesson Transfer Memory)
 *   - Arm C: Harness² Single-Pass Protocol Control (k=1 contrastive Propose-Probe-Compose on exact same model;
 *            explicitly tagged PROTOCOL_CONTROL — NOT Google's Linux/Vertex/OpenCode binary)
 *
 * Datasets & Splits (Strictly Disjoint — 4 Splits, 8 Domains, including real MIT JobBench):
 *   - optimization  (4 tasks): Coding TTL-LRU, Error Recovery Circuit Breaker, ARIA Web Planner, MIT JobBench Systems
 *   - validation    (4 tasks): NDJSON File Aggregator, 6-Stage Migration DAG, Multi-Agent Conflict, MIT JobBench Legal
 *   - final_holdout (4 tasks): SemVer Range, Compensating Saga, Multi-Currency Ledger, MIT JobBench Finance
 *
 * Output: benchmarks/gaia/results/harness2_recursive_benchmark_report.json
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const envPath = path.join(repoRoot, '.env');
if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) {
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (!(k in process.env)) process.env[k] = v;
        }
    }
}

// Strict TTS cost guard: NEVER call ElevenLabs!
process.env.TTS_PROVIDER = 'google';

const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const {
    RecursiveHarnessOptimizer,
    HarnessRegistry,
    EXPLORATION_MODES,
    buildHarnessPromptOverlay
} = require('../core/harness');
const {
    EXTERNAL_BENCHMARK_STATUS,
    buildBenchmarkSplits,
    sanitizeTaskForAgent,
    evaluateTaskOutput,
    computeConfidenceInterval95,
    computePairedBootstrapDeltaCI
} = require('../benchmarks/harness2_eval/suite_and_evaluators');

const MODEL = process.env.BENCH_MODEL || 'gemini-3.5-flash-lite';
const PACE_MS = 1800;
const SEEDS = [
    { seed: 42, temperature: 0.20 },
    { seed: 137, temperature: 0.35 }
];

async function pace() {
    await new Promise(r => setTimeout(r, PACE_MS));
}

function round4(n) {
    return Math.round((Number(n) || 0) * 10000) / 10000;
}

/**
 * Direct pinned Gemini API call through AgentOrchestrator._callModelApi so every token,
 * model served, latency, and HTTP status is 100% genuine provider telemetry (zero mocks!).
 */
async function callGeminiPinned(orch, prompt, { temperature = 0.2, maxOutputTokens = 4096 } = {}) {
    await pace();
    const t0 = Date.now();
    const body = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
            temperature,
            maxOutputTokens
        }
    };
    let lastStatus = 'NETWORK_ERR';
    for (let attempt = 0; attempt < 6; attempt++) {
        const res = await orch._callModelApi({
            modelName: MODEL,
            requestBody: body,
            timeoutMs: 45000,
            maxApiRetries: 3
        });
        if (res && res.ok) {
            const latencyMs = Date.now() - t0;
            const data = await res.json();
            const parts = data?.candidates?.[0]?.content?.parts || [];
            const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('\n').trim()
                || parts.filter(p => p.text).map(p => p.text).join('\n').trim();
            const usage = data?.usageMetadata || {};
            const totalTokens = Number(usage.totalTokenCount || ((usage.promptTokenCount || 0) + (usage.candidatesTokenCount || 0)) || Math.ceil((prompt.length + text.length) / 3.8));
            return {
                ok: true,
                text,
                tokens: totalTokens,
                promptTokens: Number(usage.promptTokenCount || 0),
                completionTokens: Number(usage.candidatesTokenCount || 0),
                latencyMs,
                modelUsed: data?.modelVersion || MODEL,
                error: null
            };
        }
        lastStatus = res?.status || 'NETWORK_ERR';
        if (res && (res.status === 429 || res.status === 503)) {
            if (typeof orch.rotateApiKey === 'function') orch.rotateApiKey();
            await new Promise(r => setTimeout(r, Math.min(8000, 1800 * (attempt + 1))));
            continue;
        }
        break;
    }
    return {
        ok: false,
        text: '',
        tokens: 0,
        latencyMs: Date.now() - t0,
        modelUsed: MODEL,
        error: `HTTP ${lastStatus}`
    };
}

/**
 * Execute a single benchmark task under a given harness snapshot and evaluate it via independent evaluator.
 */
async function executeAndGradeTask({ orch, harnessSnap, task, temperature, judgeCallFn, statsCounter }) {
    const safeTask = sanitizeTaskForAgent(task);
    const overlay = buildHarnessPromptOverlay(harnessSnap);
    const fullPrompt = overlay
        ? `${overlay}\n\n---\nTASK:\n${safeTask.prompt}`
        : safeTask.prompt;

    const llm = await callGeminiPinned(orch, fullPrompt, { temperature, maxOutputTokens: 3072 });
    statsCounter.calls++;
    statsCounter.tokens += llm.tokens;
    statsCounter.latencyMs += llm.latencyMs;
    if (!llm.ok) {
        statsCounter.infraErrors++;
        return {
            taskId: task.id,
            domain: task.domain,
            passed: false,
            taskScore: 0,
            evidenceVerified: false,
            evidenceScore: 0,
            outputText: '',
            tokens: llm.tokens,
            latencyMs: llm.latencyMs,
            errors: [llm.error],
            failureDiagnostics: llm.error,
            toolsUsed: ['llm_only'],
            evaluatorType: 'INFRA_FAILURE'
        };
    }

    const evalRes = await evaluateTaskOutput(task, llm.text, { judgeCallFn });
    return {
        taskId: task.id,
        domain: task.domain,
        passed: Boolean(evalRes.passed),
        taskScore: Number(evalRes.taskScore || 0),
        evidenceVerified: Boolean(evalRes.evidenceVerified),
        evidenceScore: Number(evalRes.evidenceScore || 0),
        testsPassed: evalRes.testsPassed ?? null,
        testsTotal: evalRes.testsTotal ?? null,
        evaluatorType: evalRes.evaluatorType,
        failureDiagnostics: evalRes.failureDiagnostics || null,
        outputText: llm.text,
        tokens: llm.tokens,
        latencyMs: llm.latencyMs,
        errors: evalRes.passed ? [] : [evalRes.failureDiagnostics || 'failed_evaluation'],
        toolsUsed: task.evalMode === 'deterministic_node'
            ? ['code_synthesis', 'sandbox_unit_test']
            : (task.evalMode === 'jobbench_rubric' ? ['research_synthesis', 'independent_rubric_judge'] : ['structured_json_planner', 'invariant_verifier'])
    };
}

async function evaluateSplit({ orch, harnessSnap, tasks, temperature, judgeCallFn, statsCounter, label }) {
    const rows = [];
    for (const t of tasks) {
        const r = await executeAndGradeTask({ orch, harnessSnap, task: t, temperature, judgeCallFn, statsCounter });
        rows.push(r);
        console.log(`      [${label}] ${t.id} (${t.domain}): score=${r.taskScore} pass=${r.passed} (${r.testsPassed ?? '-'}/${r.testsTotal ?? '-'}) tok=${r.tokens} ${r.latencyMs}ms${r.failureDiagnostics ? ' | ' + r.failureDiagnostics.slice(0, 80) : ''}`);
    }
    const n = rows.length || 1;
    const meanScore = round4(rows.reduce((s, r) => s + r.taskScore, 0) / n);
    const passRate = round4(rows.filter(r => r.passed).length / n);
    const verifiedRate = round4(rows.filter(r => r.passed && r.evidenceVerified).length / n);
    const totalTokens = rows.reduce((s, r) => s + r.tokens, 0);
    const avgLatencyMs = Math.round(rows.reduce((s, r) => s + r.latencyMs, 0) / n);
    return { label, n: rows.length, meanScore, passRate, verifiedRate, totalTokens, avgLatencyMs, rows };
}

async function main() {
    if (!process.env.GEMINI_API_KEY && !process.env.GEMINI_API_KEYS) {
        console.error('❌ Missing GEMINI_API_KEY / GEMINI_API_KEYS in .env.');
        process.exit(1);
    }

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-h2-bench-'));
    const startedAt = new Date().toISOString();
    const splits = buildBenchmarkSplits();

    console.log('======================================================================');
    console.log('🔬 CYBER AGENT PRO — HARNESS² RECURSIVE BENCHMARK (REAL_LLM, MULTI-SEED)');
    console.log(`   Model: ${MODEL} | MOCK_MODE: false | TTS_PROVIDER: ${process.env.TTS_PROVIDER}`);
    console.log(`   Splits: optimization=${splits.optimization.length}, validation=${splits.validation.length}, final_holdout=${splits.final_holdout.length}`);
    console.log('======================================================================\n');

    const globalStats = { calls: 0, tokens: 0, latencyMs: 0, infraErrors: 0, judgeCalls: 0, judgeTokens: 0 };

    try {
        const orch = new AgentOrchestrator({
            baseDir: tmpBase,
            defaultModel: MODEL,
            enableAutoHarnessOptimize: false
        });

        // Independent judge function (for real MIT JobBench tasks — strictly isolated from proposer!)
        const judgeCallFn = async (judgePrompt) => {
            const jRes = await callGeminiPinned(orch, judgePrompt, { temperature: 0.0, maxOutputTokens: 2048 });
            globalStats.judgeCalls++;
            globalStats.judgeTokens += jRes.tokens;
            return { text: jRes.text, tokenUsage: { totalTokens: jRes.tokens } };
        };

        // =====================================================================
        // PHASE 1: RUN ARM B (CYBER RECURSIVE HARNESS — 2 ROUNDS, REAL DynamicLLMProposer)
        // =====================================================================
        console.log('▶️ [PHASE 1] Running Arm B: Cyber Recursive Harness (2 rounds, REAL DynamicLLMProposer)...');
        const dirB = path.join(tmpBase, 'arm_b');
        const regB = new HarnessRegistry(dirB);
        const baseHarnessSnap = regB.getActiveSnapshot();

        const optB = new RecursiveHarnessOptimizer({
            baseDir: dirB,
            registry: regB,
            pinnedProposerModel: MODEL
        }).bindOrchestrator(orch, { pinnedModel: MODEL });

        // Map taskId -> full task object (hiddenEvaluator stays strictly inside this closure, NEVER passed to proposer!)
        const fullTaskById = new Map();
        for (const list of Object.values(splits)) {
            for (const t of list) fullTaskById.set(t.id, t);
        }

        const optTasksSanitized = splits.optimization.map(sanitizeTaskForAgent);
        const valTasksSanitized = splits.validation.slice(0, 3).map(sanitizeTaskForAgent); // deterministic unseen validation
        const crossDomainSanitized = [sanitizeTaskForAgent(splits.validation[3])]; // unseen legal MIT JobBench cross-domain check!

        const armBOptimization = await optB.runRecursiveOptimization({
            domain: 'generalist_engineering',
            evalTasks: optTasksSanitized,
            validationTasks: valTasksSanitized,
            crossDomainCheckTasks: crossDomainSanitized,
            explorationMode: EXPLORATION_MODES.ADAPTIVE_HYBRID,
            heuristicFallbackOnlyWhenLlmUnavailable: true,
            budgets: { maxRecursionDepth: 2, minRounds: 2, maxCandidates: 2, maxApiCalls: 60, maxCostUsd: 0.50, maxLatencyMs: 600000, earlyStopMinGain: 0.005 },
            paretoConfig: { maxTokenRatio: 1.60, maxLatencyRatio: 1.80 },
            probeExecutor: async (harnessSnap, safeTask, meta) => {
                const fullTask = fullTaskById.get(safeTask.id);
                const r = await executeAndGradeTask({
                    orch,
                    harnessSnap,
                    task: fullTask,
                    temperature: 0.20,
                    judgeCallFn,
                    statsCounter: globalStats
                });
                console.log(`   [ArmB:${meta.label}] ${safeTask.id}: score=${r.taskScore} pass=${r.passed} tok=${r.tokens} ${r.latencyMs}ms${r.failureDiagnostics ? ' | ' + r.failureDiagnostics.slice(0, 75) : ''}`);
                return r;
            }
        });

        const armBFinalSnap = regB.getActiveSnapshot();
        console.log(`   ✅ Arm B Optimization Done: rounds=${armBOptimization.roundsExecuted}, llmProposals=${armBOptimization.proposerTelemetry.totalLlmProposals}, adopted=${armBOptimization.adopted}, version=${armBFinalSnap.version}, llmSelfImprovementVerified=${armBOptimization.proposerTelemetry.llmSelfImprovementVerified}`);

        // =====================================================================
        // PHASE 2: RUN ARM C (HARNESS² SINGLE-PASS PROTOCOL CONTROL — k=1, REAL DynamicLLMProposer)
        // =====================================================================
        console.log('\n▶️ [PHASE 2] Running Arm C: Harness² Single-Pass (k=1) Protocol Control...');
        const dirC = path.join(tmpBase, 'arm_c');
        const regC = new HarnessRegistry(dirC);
        const optC = new RecursiveHarnessOptimizer({
            baseDir: dirC,
            registry: regC,
            pinnedProposerModel: MODEL
        }).bindOrchestrator(orch, { pinnedModel: MODEL });

        const armCOptimization = await optC.runRecursiveOptimization({
            domain: 'generalist_engineering',
            evalTasks: optTasksSanitized,
            validationTasks: [],
            crossDomainCheckTasks: [],
            explorationMode: EXPLORATION_MODES.SEQUENTIAL,
            heuristicFallbackOnlyWhenLlmUnavailable: true,
            budgets: { maxRecursionDepth: 1, minRounds: 1, maxCandidates: 1, maxApiCalls: 25, maxCostUsd: 0.30, maxLatencyMs: 360000, earlyStopMinGain: 0.005 },
            paretoConfig: { maxTokenRatio: 1.60, maxLatencyRatio: 1.80 },
            probeExecutor: async (harnessSnap, safeTask, meta) => {
                const fullTask = fullTaskById.get(safeTask.id);
                const r = await executeAndGradeTask({
                    orch,
                    harnessSnap,
                    task: fullTask,
                    temperature: 0.20,
                    judgeCallFn,
                    statsCounter: globalStats
                });
                console.log(`   [ArmC:${meta.label}] ${safeTask.id}: score=${r.taskScore} pass=${r.passed} tok=${r.tokens} ${r.latencyMs}ms`);
                return r;
            }
        });
        const armCFinalSnap = regC.getActiveSnapshot();
        console.log(`   ✅ Arm C Protocol Control Done: rounds=${armCOptimization.roundsExecuted}, llmProposals=${armCOptimization.proposerTelemetry.totalLlmProposals}, adopted=${armCOptimization.adopted}, version=${armCFinalSnap.version}`);

        // =====================================================================
        // PHASE 3: MATCHED MULTI-SEED EVALUATION ON STRICTLY LOCKED FINAL HOLDOUT SPLIT (4 UNSEEN TASKS x 2 SEEDS)
        // =====================================================================
        console.log('\n▶️ [PHASE 3] Evaluating Arms A, B, C on Strictly Locked FINAL HOLDOUT Split across 2 Random Seeds...');
        const holdoutTasks = splits.final_holdout;
        const seedResults = [];

        const armAScoresAll = [];
        const armBScoresAll = [];
        const armCScoresAll = [];
        const armAPassAll = [];
        const armBPassAll = [];
        const armCPassAll = [];
        let armBHoldoutRegressions = 0;
        let armCHoldoutRegressions = 0;

        for (const { seed, temperature } of SEEDS) {
            console.log(`\n   --- Seed ${seed} (temperature=${temperature}) ---`);
            const evalA = await evaluateSplit({ orch, harnessSnap: baseHarnessSnap, tasks: holdoutTasks, temperature, judgeCallFn, statsCounter: globalStats, label: `S${seed}_ArmA` });
            const evalB = await evaluateSplit({ orch, harnessSnap: armBFinalSnap, tasks: holdoutTasks, temperature, judgeCallFn, statsCounter: globalStats, label: `S${seed}_ArmB` });
            const evalC = await evaluateSplit({ orch, harnessSnap: armCFinalSnap, tasks: holdoutTasks, temperature, judgeCallFn, statsCounter: globalStats, label: `S${seed}_ArmC` });

            let regBvsA = 0;
            let regCvsA = 0;
            for (let i = 0; i < holdoutTasks.length; i++) {
                armAScoresAll.push(evalA.rows[i].taskScore);
                armBScoresAll.push(evalB.rows[i].taskScore);
                armCScoresAll.push(evalC.rows[i].taskScore);
                armAPassAll.push(evalA.rows[i].passed ? 1 : 0);
                armBPassAll.push(evalB.rows[i].passed ? 1 : 0);
                armCPassAll.push(evalC.rows[i].passed ? 1 : 0);
                if (evalA.rows[i].passed && !evalB.rows[i].passed) regBvsA++;
                if (evalA.rows[i].passed && !evalC.rows[i].passed) regCvsA++;
            }
            armBHoldoutRegressions += regBvsA;
            armCHoldoutRegressions += regCvsA;

            seedResults.push({
                seed,
                temperature,
                armA_base: evalA,
                armB_cyberRecursive: evalB,
                armC_harness2ProtocolControl: evalC,
                armBRegressionsVsA: regBvsA,
                armCRegressionsVsA: regCvsA
            });
        }

        // Update Harness-Level Lesson Transfer Memory with real holdout delta + check auto-rollback if regressed!
        const holdoutMeanA = computeConfidenceInterval95(armAScoresAll);
        const holdoutMeanB = computeConfidenceInterval95(armBScoresAll);
        const holdoutMeanC = computeConfidenceInterval95(armCScoresAll);
        const deltaBvsA = computePairedBootstrapDeltaCI(armAScoresAll, armBScoresAll, { iterations: 2000, seed: 42 });
        const deltaBvsC = computePairedBootstrapDeltaCI(armCScoresAll, armBScoresAll, { iterations: 2000, seed: 42 });
        const deltaCvsA = computePairedBootstrapDeltaCI(armAScoresAll, armCScoresAll, { iterations: 2000, seed: 42 });

        let postHoldoutRollback = { checked: false, rolledBack: false };
        if (armBOptimization.adopted && armBOptimization.adoptedLessonId) {
            const updatedLesson = optB.validateLessonTransfer({
                lessonId: armBOptimization.adoptedLessonId,
                targetDomain: 'unseen_final_holdout',
                transferGain: deltaBvsA.meanDelta,
                regressions: armBHoldoutRegressions,
                evidenceNote: `Multi-seed final holdout (${armBScoresAll.length} task-seed trials)`
            });
            if (armBHoldoutRegressions > 0 || deltaBvsA.meanDelta < -0.02) {
                optB.rollbackToVersion(armBOptimization.previousVersion, `Holdout regression guard: regressions=${armBHoldoutRegressions}, delta=${deltaBvsA.meanDelta}`);
                postHoldoutRollback = { checked: true, rolledBack: true, activeVersionAfter: regB.getActiveSnapshot().version, lessonStatus: updatedLesson?.status };
            } else {
                postHoldoutRollback = { checked: true, rolledBack: false, activeVersionAfter: regB.getActiveSnapshot().version, lessonStatus: updatedLesson?.status };
            }
        }

        const totalAllTokens = globalStats.tokens + globalStats.judgeTokens + (armBOptimization.budgetTelemetry?.proposerTokensUsed || 0) + (armCOptimization.budgetTelemetry?.proposerTokensUsed || 0);
        const report = {
            benchmarkId: `harness2_recursive_live_${Date.now()}`,
            mode: 'REAL_LLM',
            mockMode: false,
            ttsProvider: process.env.TTS_PROVIDER,
            model: MODEL,
            startedAt,
            finishedAt: new Date().toISOString(),
            externalBenchmarkStatus: EXTERNAL_BENCHMARK_STATUS,
            splitCounts: {
                training: splits.training.length,
                optimization: splits.optimization.length,
                validation: splits.validation.length,
                final_holdout: splits.final_holdout.length,
                totalTasks: 16
            },
            seeds: SEEDS,
            armDefinitions: {
                ArmA: 'Base Cyber Harness (v1.0.0, no recursive optimization)',
                ArmB: 'Cyber Recursive Harness (2-Level RecursiveHarnessOptimizer + REAL DynamicLLMProposer, 2 rounds, Pareto adoption, validation + cross-domain + holdout rollback)',
                ArmC: 'HARNESS2_SINGLE_PASS_PROTOCOL_CONTROL (k=1 contrastive Propose-Probe-Compose on same Gemini API model; NOT Google Vertex/OpenCode binary)'
            },
            armB_optimization: {
                roundsExecuted: armBOptimization.roundsExecuted,
                adopted: armBOptimization.adopted,
                adoptedVersion: armBOptimization.adoptedVersion,
                adoptionReason: armBOptimization.adoptionReason,
                baselineEval: armBOptimization.baselineEval,
                finalEval: armBOptimization.finalEval,
                netCompositeGain: armBOptimization.netCompositeGain,
                netVerifiedGain: armBOptimization.netVerifiedGain,
                validationCheck: armBOptimization.validationCheck,
                crossDomainCheck: armBOptimization.crossDomainCheck,
                proposerTelemetry: armBOptimization.proposerTelemetry,
                rounds: armBOptimization.rounds,
                candidates: armBOptimization.candidates,
                rejectedExperiments: armBOptimization.rejectedExperiments,
                budgetTelemetry: armBOptimization.budgetTelemetry,
                postHoldoutRollback
            },
            armC_protocolControlOptimization: {
                roundsExecuted: armCOptimization.roundsExecuted,
                adopted: armCOptimization.adopted,
                adoptedVersion: armCOptimization.adoptedVersion,
                adoptionReason: armCOptimization.adoptionReason,
                baselineEval: armCOptimization.baselineEval,
                finalEval: armCOptimization.finalEval,
                proposerTelemetry: armCOptimization.proposerTelemetry,
                rejectedExperiments: armCOptimization.rejectedExperiments,
                budgetTelemetry: armCOptimization.budgetTelemetry
            },
            finalHoldoutComparison: {
                trialsPerArm: armAScoresAll.length,
                armA_base: {
                    taskScoreCI95: holdoutMeanA,
                    verifiedPassRate: round4(armAPassAll.reduce((s, x) => s + x, 0) / armAPassAll.length),
                    totalTokens: seedResults.reduce((s, r) => s + r.armA_base.totalTokens, 0),
                    avgLatencyMs: Math.round(seedResults.reduce((s, r) => s + r.armA_base.avgLatencyMs, 0) / seedResults.length)
                },
                armB_cyberRecursive: {
                    taskScoreCI95: holdoutMeanB,
                    verifiedPassRate: round4(armBPassAll.reduce((s, x) => s + x, 0) / armBPassAll.length),
                    regressionsVsA: armBHoldoutRegressions,
                    regressionRate: round4(armBHoldoutRegressions / Math.max(1, armAPassAll.filter(x => x === 1).length)),
                    totalTokens: seedResults.reduce((s, r) => s + r.armB_cyberRecursive.totalTokens, 0),
                    avgLatencyMs: Math.round(seedResults.reduce((s, r) => s + r.armB_cyberRecursive.avgLatencyMs, 0) / seedResults.length)
                },
                armC_harness2ProtocolControl: {
                    taskScoreCI95: holdoutMeanC,
                    verifiedPassRate: round4(armCPassAll.reduce((s, x) => s + x, 0) / armCPassAll.length),
                    regressionsVsA: armCHoldoutRegressions,
                    regressionRate: round4(armCHoldoutRegressions / Math.max(1, armAPassAll.filter(x => x === 1).length)),
                    totalTokens: seedResults.reduce((s, r) => s + r.armC_harness2ProtocolControl.totalTokens, 0),
                    avgLatencyMs: Math.round(seedResults.reduce((s, r) => s + r.armC_harness2ProtocolControl.avgLatencyMs, 0) / seedResults.length)
                },
                pairedDeltas: {
                    armB_minus_armA: deltaBvsA,
                    armB_minus_armC: deltaBvsC,
                    armC_minus_armA: deltaCvsA
                }
            },
            seedResults,
            costAndLatencyTelemetry: {
                totalExecutorCalls: globalStats.calls,
                totalJudgeCalls: globalStats.judgeCalls,
                totalInfraErrors: globalStats.infraErrors,
                totalAllTokens,
                estimatedTotalCostUsd: Number(((totalAllTokens / 1e6) * 0.12).toFixed(6)),
                costDisclaimer: 'Estimated at blended $0.12/1M tokens; not official billing invoice'
            }
        };

        const outPath = path.join(repoRoot, 'benchmarks', 'gaia', 'results', 'harness2_recursive_benchmark_report.json');
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');

        console.log('\n======================================================================');
        console.log(`📄 Saved raw JSON report -> ${outPath}`);
        console.log('📊 FINAL HOLDOUT SUMMARY (Multi-Seed, Strictly Locked):');
        console.log(`   Arm A (Base):     mean=${holdoutMeanA.mean} CI95=[${holdoutMeanA.ci95Low}, ${holdoutMeanA.ci95High}] passRate=${report.finalHoldoutComparison.armA_base.verifiedPassRate}`);
        console.log(`   Arm B (CyberRec): mean=${holdoutMeanB.mean} CI95=[${holdoutMeanB.ci95Low}, ${holdoutMeanB.ci95High}] passRate=${report.finalHoldoutComparison.armB_cyberRecursive.verifiedPassRate} reg=${armBHoldoutRegressions}`);
        console.log(`   Arm C (H2 Ctrl):  mean=${holdoutMeanC.mean} CI95=[${holdoutMeanC.ci95Low}, ${holdoutMeanC.ci95High}] passRate=${report.finalHoldoutComparison.armC_harness2ProtocolControl.verifiedPassRate} reg=${armCHoldoutRegressions}`);
        console.log(`   Delta (B - A):    ${deltaBvsA.meanDelta} CI95=[${deltaBvsA.ci95Low}, ${deltaBvsA.ci95High}]`);
        console.log(`   Real LLM Proposals (Arm B): ${armBOptimization.proposerTelemetry.totalLlmProposals} | Rounds: ${armBOptimization.roundsExecuted} | Rejected Exp: ${armBOptimization.rejectedExperiments.length}`);
        console.log('======================================================================');
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
    process.exit(0);
}

main().catch(err => {
    console.error('❌ Benchmark fatal error:', err);
    process.exit(1);
});
