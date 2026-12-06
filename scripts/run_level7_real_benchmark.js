#!/usr/bin/env node
/**
 * scripts/run_level7_real_benchmark.js
 * Authentic Level 7 Empirical REAL_LLM Benchmark Suite (ZERO mock, ZERO seed leakage):
 *  - Mode: STRICT REAL_LLM (RealLlmBenchmarkAdapter + assertRealBenchmarkReport)
 *  - Safety: TTS_PROVIDER=google (NEVER triggers ElevenLabs TTS)
 *  - Experiment A: Clean Self-Learning & Cross-Task Transfer Proof
 *      (A1 No-Memory Baseline -> A2 Clean Disjoint Train Acquisition -> A3 Clean Learned Reuse)
 *  - Experiment B: 5-Stage Progressive Ablation across 14 Categories + Full 56-Task Holdout
 *      Stage 1: Baseline Fast
 *      Stage 2: Adaptive + 4-State Verification
 *      Stage 3: + Level 7 Clean Memory / Meta-Learning / Recovery / WorkManager
 *      Stage 4: + Harness² 8-Stage Validation Optimization (NO holdout leakage)
 *      Stage 5: Full Integrated Level 7 (Clean Memory + Strategy Evolution + Harness²) on ALL 56 Holdout Tasks
 *
 * Flags:
 *   --smoke   Run fast 2+2 sanity check verifying live API calls, clean learning & integrity assertions
 *   --expA    Run Experiment A only
 *   --expB    Run Experiment B only
 */

'use strict';

process.env.TTS_PROVIDER = 'google';
process.env.MOCK_MODE = 'false';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');

// Safe zero-dependency .env loader (keeps existing env overrides intact)
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath)) {
    const rawEnv = fs.readFileSync(envPath, 'utf8');
    for (const line of rawEnv.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) continue;
        const k = trimmed.slice(0, eqIdx).trim();
        let v = trimmed.slice(eqIdx + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
        }
        if (!(k in process.env)) process.env[k] = v;
    }
}

process.env.TTS_PROVIDER = 'google';
process.env.MOCK_MODE = 'false';
process.env.PORT = String(process.env.LVL7_REAL_PORT || 3097);

const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const {
    BENCHMARK_MODES,
    OUTCOME_CLASS,
    HarnessOptimizer,
    HarnessExecutionAdapter,
    TokenBudgetManager,
    createBenchmarkAdapter,
    assertRealBenchmarkReport,
    verifyDisjointTaskSplits
} = require('../core/harness');
const {
    SKILL_CATEGORIES_14,
    loadClean14GroupDataset
} = require('../benchmarks/level7/holdout_14groups_dataset');

// Boot live Express server so RUN_CODE, READ_FILE, WRITE_FILE execute physically on host
require('../server');
const { getOrchestrator, shutdownHarness } = require('../services/server_context');

const PINNED_MODEL = process.env.LVL7_REAL_MODEL || 'gemini-3.5-flash-lite';
const REPORT_PATH = path.join(ROOT_DIR, 'benchmarks', 'gaia', 'results', 'level7_real_llm_benchmark_report.json');

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function sha256File(fp) {
    return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex').slice(0, 16);
}

function round(val, digits = 4) {
    const factor = Math.pow(10, digits);
    return Math.round(Number(val || 0) * factor) / factor;
}

async function waitForLocalServer(port, headers = {}, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/harness/health`, { headers });
            if (res.ok) return true;
        } catch (_) {}
        await sleep(300);
    }
    throw new Error(`Timed out waiting for local Express server on port ${port}`);
}

function buildIsolatedOrchestrator(sandboxDir, port, extraOpts = {}) {
    fs.mkdirSync(sandboxDir, { recursive: true });
    const rawKeys = [process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY]
        .filter(Boolean)
        .join(',');
    const orch = new AgentOrchestrator(rawKeys, {
        baseDir: sandboxDir,
        serverUrl: `http://127.0.0.1:${port}`,
        defaultModel: PINNED_MODEL,
        maxRetries: 2,
        ...extraOpts
    });
    if (orch.memorySystem) {
        orch.memorySystem.benchmarkCleanMode = true;
    }
    return orch;
}

function stripHeavyTrialFields(trials = []) {
    return trials.map(t => ({
        taskId: t.taskId,
        category: t.category,
        benchmarkMode: t.benchmarkMode,
        outcomeClass: t.outcomeClass,
        passed: t.passed,
        infraFailure: t.infraFailure,
        reason: t.reason,
        provider: t.provider,
        modelRequested: t.modelRequested,
        modelServed: t.modelServed,
        modelConfig: t.modelConfig,
        llmCallCount: t.llmCallCount,
        llmCallEvidence: t.llmCallEvidence,
        tokens: t.tokens,
        latencyMs: t.latencyMs,
        toolsUsed: t.toolsUsed,
        evidenceScore: t.evidenceScore,
        evidenceVerified: t.evidenceVerified,
        provenanceUsed: t.provenanceUsed,
        legacyExperiencesLoaded: t.legacyExperiencesLoaded,
        outputExcerpt: t.outputExcerpt,
        strategySwitched: Boolean(t.rawResult?.strategySwitches?.length),
        budgetStop: Boolean(t.rawResult?.budgetExhausted)
    }));
}

function summarizeReport(adapter, extraMeta = {}) {
    const summary = adapter.computeSummary(extraMeta);
    summary.trials = stripHeavyTrialFields(summary.trials);
    const evVerifiedCount = summary.trials.filter(t => t.evidenceVerified).length;
    const totalTools = summary.trials.reduce((s, t) => s + (t.toolsUsed?.length || 0), 0);
    summary.evidenceVerifiedRate = summary.totalTasks > 0 ? round(evVerifiedCount / summary.totalTasks) : 0;
    summary.avgToolsPerTask = summary.totalTasks > 0 ? round(totalTools / summary.totalTasks, 2) : 0;
    summary.avgTokensPerTask = summary.totalTasks > 0 ? Math.round(summary.totalTokens / summary.totalTasks) : 0;
    return summary;
}

function summarizePerCategory(trials = []) {
    const map = {};
    for (const cat of SKILL_CATEGORIES_14) {
        map[cat] = {
            category: cat,
            total: 0,
            passed: 0,
            capabilityFailed: 0,
            infraFailed: 0,
            rawPassRate: 0,
            capabilityPassRate: 0,
            avgTokens: 0,
            avgLatencyMs: 0
        };
    }
    for (const t of trials) {
        const c = map[t.category] || (map[t.category] = {
            category: t.category, total: 0, passed: 0, capabilityFailed: 0, infraFailed: 0,
            rawPassRate: 0, capabilityPassRate: 0, avgTokens: 0, avgLatencyMs: 0
        });
        c.total++;
        if (t.outcomeClass === OUTCOME_CLASS.PASS) c.passed++;
        else if (t.outcomeClass === OUTCOME_CLASS.INFRA_FAILURE) c.infraFailed++;
        else c.capabilityFailed++;
        c._tokens = (c._tokens || 0) + Number(t.tokens || 0);
        c._lat = (c._lat || 0) + Number(t.latencyMs || 0);
    }
    for (const c of Object.values(map)) {
        const nonInfra = c.passed + c.capabilityFailed;
        c.rawPassRate = c.total > 0 ? round(c.passed / c.total) : 0;
        c.capabilityPassRate = nonInfra > 0 ? round(c.passed / nonInfra) : 0;
        c.avgTokens = c.total > 0 ? Math.round((c._tokens || 0) / c.total) : 0;
        c.avgLatencyMs = c.total > 0 ? Math.round((c._lat || 0) / c.total) : 0;
        delete c._tokens;
        delete c._lat;
    }
    return map;
}

async function runBatchWithPacing(adapter, tasks, contextFactory, workDir = null, opts = {}) {
    const { existingTrials = [], paceDelayMs = 3000, onTrial = null } = opts;
    const existingMap = new Map(existingTrials.map(t => [t.taskId, t]));
    let lastInfra = false;
    let executedCount = 0;
    for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        if (existingMap.has(task.id)) {
            const cached = existingMap.get(task.id);
            adapter.trials.push(cached);
            console.log(
                `   [${i + 1}/${tasks.length}] ${task.id} -> RESUMED (${cached.outcomeClass}`
                + ` | model=${cached.modelServed} | tok=${cached.tokens})`
            );
            continue;
        }
        if (executedCount > 0) {
            await sleep(lastInfra ? 25000 : paceDelayMs);
        }
        // Clean generated artifact files before each run if present so artifact tests cannot pass from stale outputs
        if (workDir && task.requireArtifactOnDisk) {
            for (const f of ['train_primes.json', 'val_fib.json', 'hold_hash.json', 'hold_audit_report.json', 'hold_checkpoint_out.json', 'hold_health_probe.py']) {
                const fp = path.join(workDir, f);
                if (task.prompt.includes(f) && fs.existsSync(fp)) {
                    try { fs.unlinkSync(fp); } catch (_) {}
                }
            }
        }
        const ctx = typeof contextFactory === 'function' ? contextFactory(task, i) : (contextFactory || {});
        const trial = await adapter.runTask(task, { taskBudgetMs: 180000, ...ctx });
        executedCount++;
        lastInfra = Boolean(trial.infraFailure);
        console.log(
            `   [${i + 1}/${tasks.length}] ${task.id} -> ${trial.outcomeClass}`
            + ` | model=${trial.modelServed} | llmCalls=${trial.llmCallCount}`
            + ` | tok=${trial.tokens} | ${trial.latencyMs}ms | reason=${trial.reason}`
        );
        if (typeof onTrial === 'function') {
            await onTrial(trial, adapter.trials);
        }
    }
}

async function runExperimentA(runRoot, scratchRoot, port, { smoke = false } = {}) {
    console.log('\n====================================================================');
    console.log('🧪 [EXPERIMENT A] CLEAN SELF-LEARNING & CROSS-TASK TRANSFER (REAL_LLM)');
    console.log('====================================================================');

    const sandboxDir = path.join(runRoot, 'expA_sandbox');
    const workDir = path.join(scratchRoot, 'expA_work');
    const ds = loadClean14GroupDataset(workDir);

    const trainIds = smoke
        ? ['train_04_tool_use', 'train_13_error_recovery']
        : ['train_02_coding_debugging', 'train_03_research_synthesis', 'train_04_tool_use', 'train_05_long_horizon', 'train_08_learning_from_feedback', 'train_13_error_recovery'];
    const targetIds = smoke
        ? ['hold_13_tu_multi_filter', 'hold_49_er_missing_fallback']
        : ['hold_08_cd_bugfix_div', 'hold_09_rs_quorum', 'hold_13_tu_multi_filter', 'hold_17_lh_pipeline_report', 'hold_34_ct_de_morgan', 'hold_49_er_missing_fallback'];

    const trainTasks = ds.train.filter(t => trainIds.includes(t.id));
    const targetHoldoutTasks = ds.holdout.filter(t => targetIds.includes(t.id));

    const orch = buildIsolatedOrchestrator(sandboxDir, port);

    // Phase A1: Clean No-Memory Baseline
    console.log(`\n📌 [A1] No-Memory Baseline on ${targetHoldoutTasks.length} unseen holdout tasks...`);
    const adapterA1 = createBenchmarkAdapter({
        mode: BENCHMARK_MODES.REAL_LLM,
        orchestrator: orch,
        pinnedModel: PINNED_MODEL,
        benchmarkName: 'ExpA_A1_NoMemoryBaseline'
    });
    await runBatchWithPacing(adapterA1, targetHoldoutTasks, () => ({
        executionMode: 'adaptive',
        disableEvolution: true,
        memoryMode: 'NO_MEMORY',
        allowCleanSelfLearnedGuidance: false,
        maxToolIterations: 8
    }), workDir);
    const reportA1 = summarizeReport(adapterA1, { phase: 'A1_no_memory_baseline' });
    assertRealBenchmarkReport(reportA1, { requireZeroSeedLeakage: true });

    // Phase A2: Clean Disjoint Train Acquisition (starts from ZERO memory!)
    console.log(`\n📌 [A2] Clean Self-Learning on ${trainTasks.length} disjoint train tasks...`);
    const adapterA2 = createBenchmarkAdapter({
        mode: BENCHMARK_MODES.REAL_LLM,
        orchestrator: orch,
        pinnedModel: PINNED_MODEL,
        benchmarkName: 'ExpA_A2_CleanTrainAcquisition'
    });
    await runBatchWithPacing(adapterA2, trainTasks, () => ({
        executionMode: 'adaptive',
        disableEvolution: false,
        cleanSelfLearning: true,
        allowCleanSelfLearnedGuidance: true,
        benchmarkCleanMode: true,
        excludeSeededMemory: true,
        maxToolIterations: 8
    }), workDir);
    const reportA2 = summarizeReport(adapterA2, { phase: 'A2_clean_train_acquisition' });
    assertRealBenchmarkReport(reportA2, { requireZeroSeedLeakage: true });

    const episodesAfterTrain = orch.memorySystem._readEpisodes();
    const principlesAfterTrain = orch.metaLearning ? orch.metaLearning._readPrinciples() : [];
    const memoriesAfterTrain = orch.memorySystem._readSemantic();
    const proceduralAfterTrain = orch.memorySystem._readProcedural ? orch.memorySystem._readProcedural() : [];
    console.log(`   🧠 Clean Sandbox State Post-Train: episodes=${episodesAfterTrain.length} (verified=${episodesAfterTrain.filter(e => e.verified).length}), semantic=${memoriesAfterTrain.length}, procedural=${proceduralAfterTrain.length}, transferPrinciples=${principlesAfterTrain.length}`);

    // Phase A3: Same unseen holdout tasks WITH newly learned clean memory + transfer principles
    console.log(`\n📌 [A3] Post-Learning Reuse + Cross-Task Transfer on SAME ${targetHoldoutTasks.length} holdout tasks...`);
    const adapterA3 = createBenchmarkAdapter({
        mode: BENCHMARK_MODES.REAL_LLM,
        orchestrator: orch,
        pinnedModel: PINNED_MODEL,
        benchmarkName: 'ExpA_A3_CleanSelfLearnedReuse'
    });
    await runBatchWithPacing(adapterA3, targetHoldoutTasks, () => ({
        executionMode: 'adaptive',
        disableEvolution: false,
        cleanSelfLearning: true,
        allowCleanSelfLearnedGuidance: true,
        benchmarkCleanMode: true,
        excludeSeededMemory: true,
        maxToolIterations: 8
    }), workDir);
    const reportA3 = summarizeReport(adapterA3, { phase: 'A3_clean_learned_reuse' });
    assertRealBenchmarkReport(reportA3, { requireZeroSeedLeakage: true });

    const deltaRaw = round(reportA3.rawPassRate - reportA1.rawPassRate);
    const deltaCap = round(reportA3.capabilityPassRate - reportA1.capabilityPassRate);
    const tokenDeltaPct = reportA1.avgTokensPerTask > 0
        ? round(((reportA3.avgTokensPerTask - reportA1.avgTokensPerTask) / reportA1.avgTokensPerTask) * 100, 1)
        : 0;
    const latencyDeltaMs = reportA3.avgLatencyMs - reportA1.avgLatencyMs;

    return {
        benchmarkMode: BENCHMARK_MODES.REAL_LLM,
        zeroSeedLeakageVerified: true,
        disjointTrainTaskIds: trainTasks.map(t => t.id),
        unseenHoldoutTaskIds: targetHoldoutTasks.map(t => t.id),
        learnedArtifactsInCleanSandbox: {
            episodesCount: episodesAfterTrain.length,
            verifiedEpisodesCount: episodesAfterTrain.filter(e => e.verified).length,
            selfLearnedMemoriesCount: memoriesAfterTrain.filter(m => m.provenance === 'SELF_LEARNED').length + proceduralAfterTrain.filter(p => p.provenance === 'SELF_LEARNED').length,
            semanticMemoriesCount: memoriesAfterTrain.length,
            proceduralSkillsCount: proceduralAfterTrain.length,
            transferPrinciplesCount: principlesAfterTrain.length,
            legacyExperiencesLoaded: 0
        },
        phaseA1_noMemoryBaseline: reportA1,
        phaseA2_cleanTrainAcquisition: reportA2,
        phaseA3_cleanLearnedReuse: reportA3,
        deltas: {
            rawPassRateDelta: deltaRaw,
            capabilityPassRateDelta: deltaCap,
            avgTokensDeltaPct: tokenDeltaPct,
            avgLatencyDeltaMs: latencyDeltaMs
        }
    };
}

async function runStage1To4AndStage5(runRoot, scratchRoot, port, saveProgressCb, { smoke = false, resume = false, existingExpB = null } = {}) {
    console.log('\n====================================================================');
    console.log('🏗️ [EXPERIMENT B] 5-STAGE ABLATION + FULL 56-TASK HOLDOUT (REAL_LLM)');
    console.log('====================================================================');

    const baseDs = loadClean14GroupDataset(path.join(scratchRoot, 'schema_check'));
    const splitCheck = verifyDisjointTaskSplits(baseDs.train, baseDs.validation, baseDs.holdout);
    if (!splitCheck.disjoint) {
        throw new Error(`Dataset splits are NOT disjoint: ${JSON.stringify(splitCheck)}`);
    }
    console.log(`✅ Disjoint Split Integrity Verified: Train=${splitCheck.counts.train}, Val=${splitCheck.counts.validation}, Holdout=${splitCheck.counts.holdout}`);

    // 1st holdout task per each of the 14 categories -> 14 matched representative tasks
    const sample14Ids = new Set(SKILL_CATEGORIES_14.map(cat => baseDs.holdout.find(t => t.category === cat).id));
    const pickHoldout14 = (ds) => smoke
        ? ds.holdout.filter(t => ['hold_01_gr_bayes', 'hold_13_tu_multi_filter'].includes(t.id))
        : ds.holdout.filter(t => sample14Ids.has(t.id));

    const stages = {};
    const expected14 = smoke ? 2 : 14;

    // ------------------------------------------------------------------
    // STAGE 1: Baseline Fast (legacy-like lightweight fast bypass)
    // ------------------------------------------------------------------
    if (resume && existingExpB?.stage1_baselineFast?.totalTasks === expected14) {
        stages.stage1_baselineFast = existingExpB.stage1_baselineFast;
        console.log('\n♻️ [Stage 1] Resumed existing stage1_baselineFast from report.');
    } else {
        console.log('\n🔹 [Stage 1] Baseline Fast Mode (disableEvolution, maxIter=3)...');
        const workS1 = path.join(scratchRoot, 'stage1_work');
        const dsS1 = loadClean14GroupDataset(workS1);
        const orchS1 = buildIsolatedOrchestrator(path.join(runRoot, 'stage1_sandbox'), port);
        const ad1 = createBenchmarkAdapter({
            mode: BENCHMARK_MODES.REAL_LLM,
            orchestrator: orchS1,
            pinnedModel: PINNED_MODEL,
            benchmarkName: 'Stage1_Baseline_Fast'
        });
        await runBatchWithPacing(ad1, pickHoldout14(dsS1), () => ({
            executionMode: 'fast',
            disableEvolution: true,
            allowCleanSelfLearnedGuidance: false,
            maxToolIterations: 3
        }), workS1);
        stages.stage1_baselineFast = summarizeReport(ad1, { stage: 1, label: 'Baseline_Fast' });
        assertRealBenchmarkReport(stages.stage1_baselineFast, { requireZeroSeedLeakage: true });
        await saveProgressCb({ stage1_baselineFast: stages.stage1_baselineFast });
    }

    // ------------------------------------------------------------------
    // STAGE 2: Upgraded Adaptive + 4-State Verification (No Evolution / No Harness²)
    // ------------------------------------------------------------------
    if (resume && existingExpB?.stage2_adaptiveVerified?.totalTasks === expected14) {
        stages.stage2_adaptiveVerified = existingExpB.stage2_adaptiveVerified;
        console.log('\n♻️ [Stage 2] Resumed existing stage2_adaptiveVerified from report.');
    } else {
        console.log('\n🔹 [Stage 2] Adaptive + 4-State Verification (disableEvolution)...');
        const workS2 = path.join(scratchRoot, 'stage2_work');
        const dsS2 = loadClean14GroupDataset(workS2);
        const orchS2 = buildIsolatedOrchestrator(path.join(runRoot, 'stage2_sandbox'), port);
        const ad2 = createBenchmarkAdapter({
            mode: BENCHMARK_MODES.REAL_LLM,
            orchestrator: orchS2,
            pinnedModel: PINNED_MODEL,
            benchmarkName: 'Stage2_Adaptive_Verified'
        });
        await runBatchWithPacing(ad2, pickHoldout14(dsS2), () => ({
            executionMode: 'adaptive',
            disableEvolution: true,
            allowCleanSelfLearnedGuidance: false,
            maxToolIterations: 8
        }), workS2);
        stages.stage2_adaptiveVerified = summarizeReport(ad2, { stage: 2, label: 'Adaptive_Verified' });
        assertRealBenchmarkReport(stages.stage2_adaptiveVerified, { requireZeroSeedLeakage: true });
        await saveProgressCb({ stage2_adaptiveVerified: stages.stage2_adaptiveVerified });
    }

    // ------------------------------------------------------------------
    // STAGE 3: + Clean Self-Learning Memory + Meta-Learning + Recovery + WorkManager
    // ------------------------------------------------------------------
    if (resume && existingExpB?.stage3_level7MemoryMetaRecovery?.totalTasks === expected14) {
        stages.stage3_level7MemoryMetaRecovery = existingExpB.stage3_level7MemoryMetaRecovery;
        console.log('\n♻️ [Stage 3] Resumed existing stage3_level7MemoryMetaRecovery from report.');
    } else {
        console.log('\n🔹 [Stage 3] + Level 7 Clean Memory, Meta-Learning & Recovery...');
        const workS3 = path.join(scratchRoot, 'stage3_work');
        const dsS3 = loadClean14GroupDataset(workS3);
        const orchS3 = buildIsolatedOrchestrator(path.join(runRoot, 'stage3_sandbox'), port);

        // Clean self-learning solely on disjoint Train split
        const trainSubsetS3 = smoke ? dsS3.train.slice(0, 2) : dsS3.train;
        console.log(`   📚 Training clean sandbox on ${trainSubsetS3.length} disjoint train tasks...`);
        const ad3Train = createBenchmarkAdapter({
            mode: BENCHMARK_MODES.REAL_LLM,
            orchestrator: orchS3,
            pinnedModel: PINNED_MODEL,
            benchmarkName: 'Stage3_CleanTrain'
        });
        await runBatchWithPacing(ad3Train, trainSubsetS3, () => ({
            executionMode: 'adaptive',
            disableEvolution: false,
            cleanSelfLearning: true,
            allowCleanSelfLearnedGuidance: true,
            benchmarkCleanMode: true,
            excludeSeededMemory: true,
            maxToolIterations: 8
        }), workS3);

        const ad3 = createBenchmarkAdapter({
            mode: BENCHMARK_MODES.REAL_LLM,
            orchestrator: orchS3,
            pinnedModel: PINNED_MODEL,
            benchmarkName: 'Stage3_Level7_Memory_Meta_Recovery'
        });
        await runBatchWithPacing(ad3, pickHoldout14(dsS3), () => ({
            executionMode: 'adaptive',
            disableEvolution: false,
            cleanSelfLearning: true,
            allowCleanSelfLearnedGuidance: true,
            benchmarkCleanMode: true,
            excludeSeededMemory: true,
            maxToolIterations: 8
        }), workS3);
        stages.stage3_level7MemoryMetaRecovery = summarizeReport(ad3, {
            stage: 3,
            label: 'Adaptive_Plus_Level7_Memory_Meta_Recovery',
            cleanTrainSummary: {
                tasks: ad3Train.trials.length,
                passed: ad3Train.trials.filter(t => t.passed).length,
                memoriesAcquired: orchS3.memorySystem._readSemantic().length,
                transferPrinciples: orchS3.metaLearning ? orchS3.metaLearning._readPrinciples().length : 0
            }
        });
        assertRealBenchmarkReport(stages.stage3_level7MemoryMetaRecovery, { requireZeroSeedLeakage: true });
        await saveProgressCb({ stage3_level7MemoryMetaRecovery: stages.stage3_level7MemoryMetaRecovery });
    }

    // ------------------------------------------------------------------
    // STAGE 4: + Harness² 8-Stage Validation Optimization (No Evolution Memory)
    // ------------------------------------------------------------------
    let validatedHarnessSnap = existingExpB?.stage4_adaptivePlusHarness2?.adoptedHarnessSnapshot || null;
    if (resume && existingExpB?.stage4_adaptivePlusHarness2?.totalTasks === expected14 && validatedHarnessSnap) {
        stages.stage4_adaptivePlusHarness2 = existingExpB.stage4_adaptivePlusHarness2;
        console.log('\n♻️ [Stage 4] Resumed existing stage4_adaptivePlusHarness2 from report.');
    } else {
        console.log('\n🔹 [Stage 4] + Harness² Closed-Loop Optimization on Clean Validation Split...');
        const sandboxS4 = path.join(runRoot, 'stage4_sandbox');
        const workS4 = path.join(scratchRoot, 'stage4_work');
        const dsS4 = loadClean14GroupDataset(workS4);
        const orchS4 = buildIsolatedOrchestrator(sandboxS4, port);

        const budgetMgr = new TokenBudgetManager(sandboxS4, {
            optimizationHourlyCap: 250000,
            optimizationDailyCap: 800000
        });
        const optimizer = new HarnessOptimizer({
            baseDir: sandboxS4,
            modelRouter: orchS4.modelRouter,
            verifier: orchS4.verifier,
            tokenBudgetManager: budgetMgr,
            adoptionPolicy: {
                minRunsRequired: 1,
                minWeightedGain: 0.05,
                maxTokenInflationRatio: 1.45,
                requireValidExperiment: true
            }
        });
        const probeExec = HarnessExecutionAdapter.createOrchestratorExecutor(orchS4, {
            executionMode: 'adaptive',
            timeoutMs: 180000,
            maxToolIterations: 7
        });

        let lastHInfra = false;
        let hIdx = 0;
        const pacedProbeExec = async (isolatedEnv, benchTask, runIndex) => {
            if (hIdx++ > 0) await sleep(lastHInfra ? 25000 : 2500);
            const r = await probeExec(isolatedEnv, benchTask, runIndex);
            lastHInfra = Boolean(r.infraFailure);
            return r;
        };

        const valEvalTasks = dsS4.validation.filter(t => ['val_03_research_synthesis', 'val_04_tool_use'].includes(t.id));
        const valMonitorTasks = dsS4.validation.filter(t => ['val_01_general_reasoning', 'val_06_workflow_automation'].includes(t.id));

        const hLoopResult = await optimizer.runContinuousMonitorAndOptimize({
            recentTraces: [
                { domain: 'tool_use', qualityScore: 0.58, errors: ['unverified numeric assertion'] },
                { domain: 'research', qualityScore: 0.62, errors: ['incomplete citation extraction'] }
            ],
            evalTasks: valEvalTasks,
            monitorTasks: smoke ? valEvalTasks : valMonitorTasks,
            executor: pacedProbeExec,
            controlInvariants: {
                model: PINNED_MODEL,
                provider: 'google_gemini',
                strictPinnedModel: true,
                runsPerTask: 1,
                toolBudget: 7,
                timeoutMs: 180000,
                maxRetries: 2,
                recoveryWaitMs: 3000,
                maxConcurrency: 1
            },
            policyOverrides: { force: true, maxCandidates: 2, minTasksRequired: 2, minMonitorTraces: 2, maxConcurrency: 1 }
        });

        validatedHarnessSnap = optimizer.registry.getActiveSnapshot();
        console.log(`   🔧 Harness² Stage 4 Loop: stage=${hLoopResult.stage}, adopted=${hLoopResult.adopted}, activeVersion=${validatedHarnessSnap.version}, rolledBack=${hLoopResult.rolledBack}`);

        const ad4 = createBenchmarkAdapter({
            mode: BENCHMARK_MODES.REAL_LLM,
            orchestrator: orchS4,
            pinnedModel: PINNED_MODEL,
            benchmarkName: 'Stage4_Adaptive_Plus_Harness2'
        });
        await runBatchWithPacing(ad4, pickHoldout14(dsS4), () => ({
            executionMode: 'adaptive',
            disableEvolution: true,
            allowCleanSelfLearnedGuidance: false,
            harnessOverride: validatedHarnessSnap,
            maxToolIterations: 8
        }), workS4);
        stages.stage4_adaptivePlusHarness2 = summarizeReport(ad4, {
            stage: 4,
            label: 'Adaptive_Plus_Harness2',
            harnessLoopSummary: {
                stage: hLoopResult.stage,
                adopted: Boolean(hLoopResult.adopted),
                rolledBack: Boolean(hLoopResult.rolledBack),
                activeVersion: validatedHarnessSnap.version,
                monitorAgainPostScore: hLoopResult.monitorAgain?.postWeightedScore ?? null
            },
            adoptedHarnessSnapshot: validatedHarnessSnap
        });
        assertRealBenchmarkReport(stages.stage4_adaptivePlusHarness2, { requireZeroSeedLeakage: true });
        await saveProgressCb({ stage4_adaptivePlusHarness2: stages.stage4_adaptivePlusHarness2 });
    }

    // ------------------------------------------------------------------
    // STAGE 5: Full Integrated Level 7 on ALL 56 Disjoint Holdout Tasks
    // ------------------------------------------------------------------
    if (resume && existingExpB?.stage5_full56Holdout?.totalTasks === (smoke ? 2 : 56) && existingExpB?.stage5_matched14Slice) {
        stages.stage5_matched14Slice = existingExpB.stage5_matched14Slice;
        stages.stage5_full56Holdout = existingExpB.stage5_full56Holdout;
        console.log('\n♻️ [Stage 5] Resumed existing stage5_full56Holdout from report.');
    } else {
        console.log('\n🔹 [Stage 5] Full Integrated Level 7 (Clean Memory + Strategy Evolution + Harness²) on FULL Holdout...');
        const cp = (!smoke && resume && existingExpB?.stage5_checkpoint?.sandboxDir && fs.existsSync(existingExpB.stage5_checkpoint.sandboxDir))
            ? existingExpB.stage5_checkpoint
            : null;
        const sandboxS5 = cp ? cp.sandboxDir : path.join(ROOT_DIR, 'memory', 'harness', 'live_level7_runs', 'stage5_checkpoint_sandbox');
        const workS5 = cp ? cp.workDir : path.join(ROOT_DIR, 'output', 'level7_real_stage5_work');
        if (!cp) {
            try { fs.rmSync(sandboxS5, { recursive: true, force: true }); } catch (_) {}
            try { fs.rmSync(workS5, { recursive: true, force: true }); } catch (_) {}
        }
        fs.mkdirSync(sandboxS5, { recursive: true });
        fs.mkdirSync(workS5, { recursive: true });

        const dsS5 = loadClean14GroupDataset(workS5);
        const orchS5 = buildIsolatedOrchestrator(sandboxS5, port);

        // 5A: Clean Train across all 14 categories (checkpointed so partial runs resume safely)
        const trainS5 = smoke ? dsS5.train.slice(0, 2) : dsS5.train;
        console.log(`   📚 [5A] Clean Train Acquisition across ${trainS5.length} tasks...`);
        const ad5Train = createBenchmarkAdapter({
            mode: BENCHMARK_MODES.REAL_LLM,
            orchestrator: orchS5,
            pinnedModel: PINNED_MODEL,
            benchmarkName: 'Stage5_CleanTrain14'
        });
        const cpState = cp ? { ...cp } : {
            sandboxDir: sandboxS5,
            workDir: workS5,
            trainCompleted: false,
            trainTrials: [],
            strategyEvoDone: false,
            strategyEvoReport: null,
            holdoutTrials: []
        };
        await runBatchWithPacing(ad5Train, trainS5, () => ({
            executionMode: 'adaptive',
            disableEvolution: false,
            cleanSelfLearning: true,
            allowCleanSelfLearnedGuidance: true,
            benchmarkCleanMode: true,
            excludeSeededMemory: true,
            harnessOverride: validatedHarnessSnap,
            maxToolIterations: 8
        }), workS5, {
            existingTrials: cp ? (cp.trainTrials || []) : [],
            paceDelayMs: 3000,
            onTrial: async (_t, allTrials) => {
                if (smoke) return;
                cpState.trainTrials = stripHeavyTrialFields(allTrials);
                await saveProgressCb({ stage5_checkpoint: cpState });
            }
        });
        cpState.trainCompleted = true;
        cpState.trainTrials = stripHeavyTrialFields(ad5Train.trials);

        // 5B: Live Sandboxed Strategy Evolution check on Validation tasks (zero holdout contact!)
        let strategyEvoReport = cpState.strategyEvoDone ? cpState.strategyEvoReport : null;
        if (!smoke && !cpState.strategyEvoDone && orchS5.metaLearning && typeof orchS5.metaLearning.runSandboxedStrategyEvolution === 'function') {
            console.log('   🧬 [5B] Running Live Sandboxed Strategy Evolution on Validation Split...');
            const targetVal = dsS5.validation.filter(t => ['val_03_research_synthesis', 'val_04_tool_use'].includes(t.id));
            const genVal = dsS5.validation.filter(t => ['val_08_learning_from_feedback'].includes(t.id));
            let sEvoIdx = 0;
            strategyEvoReport = await orchS5.metaLearning.runSandboxedStrategyEvolution({
                targetSchema: 'DOCUMENT_PARTITION_EXTRACTION',
                incumbentId: 'adaptive_verified',
                failureDiagnostics: ['missed verification assertion or distractor value'],
                targetTasks: targetVal,
                generalizationTasks: genVal,
                sandboxExecutor: async (spec, task) => {
                    if (sEvoIdx++ > 0) await sleep(1500);
                    const r = await orchS5.execute(task.prompt, {
                        taskId: `sevo_${spec.strategyId}_${task.id}_${Date.now()}`,
                        domain: task.domain,
                        benchmark: true,
                        benchmarkCleanMode: true,
                        excludeSeededMemory: true,
                        allowMockFallback: false,
                        strictPinnedModel: true,
                        model: PINNED_MODEL,
                        executionMode: 'adaptive',
                        disableEvolution: true,
                        strategyConfigOverride: spec.strategyConfig,
                        maxToolIterations: spec.strategyConfig?.maxToolIterations || 8
                    });
                    const passed = typeof task.checkFn === 'function' ? Boolean(task.checkFn(r.result, r, task)) : Boolean(r.success);
                    return {
                        passed,
                        evidenceScore: Number(r.verificationReport?.evidenceScore || (passed ? 0.85 : 0.3)),
                        tokens: Number(r.stats?.taskUsage?.totalTokens || 0)
                    };
                }
            });
            console.log(`   🧬 Strategy Evolution Outcome: adopted=${strategyEvoReport.adopted}, schema=${strategyEvoReport.targetSchema}, evaluated=${strategyEvoReport.evaluated?.length || 0}`);
            cpState.strategyEvoDone = true;
            cpState.strategyEvoReport = strategyEvoReport ? {
                adopted: Boolean(strategyEvoReport.adopted),
                adoptedStrategyId: strategyEvoReport.adoptedStrategyId || null,
                targetSchema: strategyEvoReport.targetSchema,
                evaluated: strategyEvoReport.evaluated || []
            } : null;
            await saveProgressCb({ stage5_checkpoint: cpState });
        }

        // 5C: Full Disjoint Holdout Evaluation (ALL 56 tasks in full mode, 4 per category x 14 categories)
        const holdoutEvalSet = smoke ? pickHoldout14(dsS5) : dsS5.holdout;
        console.log(`\n   🏁 [5C] Evaluating Full Integrated Level 7 across ${holdoutEvalSet.length} Disjoint Holdout Tasks...`);
        const ad5 = createBenchmarkAdapter({
            mode: BENCHMARK_MODES.REAL_LLM,
            orchestrator: orchS5,
            pinnedModel: PINNED_MODEL,
            benchmarkName: 'Stage5_Full_Integrated_Level7_56Holdout'
        });
        await runBatchWithPacing(ad5, holdoutEvalSet, () => ({
            executionMode: 'adaptive',
            disableEvolution: false,
            cleanSelfLearning: true,
            allowCleanSelfLearnedGuidance: true,
            benchmarkCleanMode: true,
            excludeSeededMemory: true,
            harnessOverride: validatedHarnessSnap,
            maxToolIterations: 8
        }), workS5, {
            existingTrials: cp ? (cp.holdoutTrials || []) : [],
            paceDelayMs: smoke ? 2500 : 3500,
            onTrial: async (_t, allTrials) => {
                if (smoke) return;
                cpState.holdoutTrials = stripHeavyTrialFields(allTrials);
                await saveProgressCb({ stage5_checkpoint: cpState });
            }
        });

        const fullReport56 = summarizeReport(ad5, {
            stage: 5,
            label: 'Full_Integrated_Level7',
            perCategory: summarizePerCategory(ad5.trials),
            strategyEvolutionSummary: strategyEvoReport ? {
                adopted: Boolean(strategyEvoReport.adopted),
                adoptedStrategyId: strategyEvoReport.adoptedStrategyId || null,
                candidatesEvaluated: strategyEvoReport.evaluated?.length || 0
            } : null,
            cleanTrainSummary: {
                tasks: ad5Train.trials.length,
                passed: ad5Train.trials.filter(t => t.passed).length,
                memoriesAcquired: orchS5.memorySystem._readSemantic().length,
                transferPrinciples: orchS5.metaLearning ? orchS5.metaLearning._readPrinciples().length : 0
            }
        });
        assertRealBenchmarkReport(fullReport56, { requireZeroSeedLeakage: true });

        // Matched 14-task slice (strictly apples-to-apples against Stages 1..4)
        const matched14Trials = fullReport56.trials.filter(t => smoke || sample14Ids.has(t.taskId));
        const mPasses = matched14Trials.filter(t => t.outcomeClass === OUTCOME_CLASS.PASS).length;
        const mCapFail = matched14Trials.filter(t => t.outcomeClass === OUTCOME_CLASS.CAPABILITY_FAILURE).length;
        const mInfraFail = matched14Trials.filter(t => t.outcomeClass === OUTCOME_CLASS.INFRA_FAILURE).length;
        const mTotal = matched14Trials.length;
        const mTokens = matched14Trials.reduce((s, t) => s + Number(t.tokens || 0), 0);
        const mLat = mTotal > 0 ? Math.round(matched14Trials.reduce((s, t) => s + Number(t.latencyMs || 0), 0) / mTotal) : 0;

        stages.stage5_matched14Slice = {
            stage: 5,
            label: 'Full_Integrated_Level7 (Matched 14-Task Slice)',
            benchmarkMode: BENCHMARK_MODES.REAL_LLM,
            eligibleForRealEvaluation: true,
            totalTasks: mTotal,
            passedCount: mPasses,
            capabilityFailureCount: mCapFail,
            infraFailureCount: mInfraFail,
            rawPassRate: mTotal > 0 ? round(mPasses / mTotal) : 0,
            capabilityPassRate: (mPasses + mCapFail) > 0 ? round(mPasses / (mPasses + mCapFail)) : 0,
            infraFailureRate: mTotal > 0 ? round(mInfraFail / mTotal) : 0,
            avgTokensPerTask: mTotal > 0 ? Math.round(mTokens / mTotal) : 0,
            avgLatencyMs: mLat,
            evidenceVerifiedRate: mTotal > 0 ? round(matched14Trials.filter(t => t.evidenceVerified).length / mTotal) : 0,
            trials: matched14Trials
        };
        stages.stage5_full56Holdout = fullReport56;
        await saveProgressCb({
            stage5_checkpoint: undefined,
            stage5_matched14Slice: stages.stage5_matched14Slice,
            stage5_full56Holdout: stages.stage5_full56Holdout
        });
        try { fs.rmSync(workS5, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(sandboxS5, { recursive: true, force: true }); } catch (_) {}
    }

    return {
        splitIntegrity: splitCheck,
        matched14AblationTable: [
            stages.stage1_baselineFast,
            stages.stage2_adaptiveVerified,
            stages.stage3_level7MemoryMetaRecovery,
            stages.stage4_adaptivePlusHarness2,
            stages.stage5_matched14Slice
        ].filter(Boolean).map(s => ({
            stage: s.stage,
            label: s.label,
            totalTasks: s.totalTasks,
            passed: s.passedCount,
            capabilityFailures: s.capabilityFailureCount,
            infraFailures: s.infraFailureCount,
            rawPassRate: s.rawPassRate,
            capabilityPassRate: s.capabilityPassRate,
            evidenceVerifiedRate: s.evidenceVerifiedRate,
            avgTokensPerTask: s.avgTokensPerTask,
            avgLatencyMs: s.avgLatencyMs
        })),
        ...stages
    };
}

async function main() {
    const args = process.argv.slice(2);
    const smoke = args.includes('--smoke');
    const onlyA = args.includes('--expA');
    const onlyB = args.includes('--expB');
    const resume = args.includes('--resume');

    const expPath = path.join(ROOT_DIR, 'memory', 'experiences.json');
    const preExpHash = fs.existsSync(expPath) ? sha256File(expPath) : null;
    const preExpCount = fs.existsSync(expPath) ? JSON.parse(fs.readFileSync(expPath, 'utf8')).length : 0;

    const authHeaders = process.env.AGENT_SECRET_KEY ? { 'x-agent-key': process.env.AGENT_SECRET_KEY } : {};
    await waitForLocalServer(process.env.PORT, authHeaders, 15000);
    console.log(`🌐 Live Server Ready on http://127.0.0.1:${process.env.PORT} | Model=${PINNED_MODEL} | TTS_PROVIDER=${process.env.TTS_PROVIDER}`);

    const { globalOrchestrator } = getOrchestrator();
    if (!globalOrchestrator || globalOrchestrator.fetch) {
        throw new Error('Global orchestrator invalid or contains mock fetch!');
    }

    const runId = `lvl7_real_${smoke ? 'smoke_' : ''}${Date.now()}`;
    const runRoot = path.join(ROOT_DIR, 'memory', 'harness', 'live_level7_runs', runId);
    const scratchRoot = path.join(ROOT_DIR, 'output', `level7_real_scratch_${runId}`);
    fs.mkdirSync(runRoot, { recursive: true });
    fs.mkdirSync(scratchRoot, { recursive: true });

    let existingPrev = {};
    if ((onlyA || onlyB || resume) && !smoke && fs.existsSync(REPORT_PATH)) {
        try { existingPrev = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8')); } catch (_) {}
    }

    const outReport = {
        timestamp: new Date().toISOString(),
        runId,
        smokeMode: smoke,
        benchmarkMode: BENCHMARK_MODES.REAL_LLM,
        eligibleForRealEvaluation: true,
        provider: 'google_gemini',
        pinnedModel: PINNED_MODEL,
        ttsProviderUsed: process.env.TTS_PROVIDER,
        experimentA_cleanLearningAndTransfer: onlyB ? (existingPrev.experimentA_cleanLearningAndTransfer || null) : null,
        experimentB_ablationAnd56Holdout: (onlyA || resume) ? (existingPrev.experimentB_ablationAnd56Holdout || null) : null,
        experiencesIntegrity: null
    };

    const saveIncremental = async (partialExpB = null) => {
        if (partialExpB) {
            outReport.experimentB_ablationAnd56Holdout = {
                ...(outReport.experimentB_ablationAnd56Holdout || {}),
                ...partialExpB
            };
            if (Object.prototype.hasOwnProperty.call(partialExpB, 'stage5_checkpoint') && partialExpB.stage5_checkpoint === undefined) {
                delete outReport.experimentB_ablationAnd56Holdout.stage5_checkpoint;
            }
        }
        fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
        fs.writeFileSync(REPORT_PATH, JSON.stringify(outReport, null, 2), 'utf8');
    };

    try {
        if (!onlyB) {
            outReport.experimentA_cleanLearningAndTransfer = await runExperimentA(runRoot, scratchRoot, process.env.PORT, { smoke });
            await saveIncremental();
        }
        if (!onlyA) {
            outReport.experimentB_ablationAnd56Holdout = await runStage1To4AndStage5(runRoot, scratchRoot, process.env.PORT, saveIncremental, {
                smoke,
                resume,
                existingExpB: existingPrev.experimentB_ablationAnd56Holdout || null
            });
            await saveIncremental();
        }

        const postExpHash = fs.existsSync(expPath) ? sha256File(expPath) : null;
        const postExpCount = fs.existsSync(expPath) ? JSON.parse(fs.readFileSync(expPath, 'utf8')).length : 0;
        outReport.experiencesIntegrity = {
            preCount: preExpCount,
            postCount: postExpCount,
            preSha256: preExpHash,
            postSha256: postExpHash,
            preserved: preExpCount === postExpCount && preExpHash === postExpHash
        };
        await saveIncremental();

        console.log('\n====================================================================');
        console.log('🏁 LIVE LEVEL 7 REAL_LLM BENCHMARK COMPLETE');
        console.log('====================================================================');
        if (outReport.experimentA_cleanLearningAndTransfer) {
            const ea = outReport.experimentA_cleanLearningAndTransfer;
            console.log(`🧪 [Exp A] Baseline=${(ea.phaseA1_noMemoryBaseline.rawPassRate * 100).toFixed(1)}% -> Post-Clean-Learning=${(ea.phaseA3_cleanLearnedReuse.rawPassRate * 100).toFixed(1)}% (Delta=${(ea.deltas.rawPassRateDelta * 100).toFixed(1)}%, TokenDelta=${ea.deltas.avgTokensDeltaPct}%)`);
        }
        if (outReport.experimentB_ablationAnd56Holdout?.matched14AblationTable) {
            console.log('📊 [Exp B] 5-Stage Matched Ablation:');
            console.table(outReport.experimentB_ablationAnd56Holdout.matched14AblationTable);
        }
        if (outReport.experimentB_ablationAnd56Holdout?.stage5_full56Holdout) {
            const f56 = outReport.experimentB_ablationAnd56Holdout.stage5_full56Holdout;
            console.log(`🏆 [Full Holdout] ${f56.passedCount}/${f56.totalTasks} PASSED | Raw=${(f56.rawPassRate * 100).toFixed(1)}% | Capability=${(f56.capabilityPassRate * 100).toFixed(1)}% | InfraFail=${f56.infraFailureCount} | AvgTok=${f56.avgTokensPerTask}`);
        }
        console.log(`🔒 experiences.json preserved: ${outReport.experiencesIntegrity.preserved} (${postExpCount} entries)`);
        console.log(`💾 Report saved: ${REPORT_PATH}`);
    } finally {
        try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
        await shutdownHarness({ timeoutMs: 3000 });
    }
    process.exit(0);
}

main().catch(async (err) => {
    console.error('❌ Level 7 REAL_LLM benchmark failed:', err);
    try { await shutdownHarness({ timeoutMs: 2000 }); } catch (_) {}
    process.exit(1);
});
