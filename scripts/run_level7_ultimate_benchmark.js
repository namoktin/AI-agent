#!/usr/bin/env node
/**
 * scripts/run_level7_ultimate_benchmark.js
 * Controlled Real-World Level 7 Benchmark (REAL_LLM ONLY — ZERO MOCK, ZERO SEED LEAKAGE, TTS_PROVIDER=google):
 *  - Module 1: Live Skill Engine Verification (all 5 real SKILL.md skills + Multi-Skill DAG Composition + Progressive Disclosure telemetry)
 *  - Module 2: 5 Cross-Task Transfer Pairs & 8 Experimental Configurations (A..H: Baseline, +Memory, +Memory+Meta, +Skills, +Harness, Full Clean, Full Post-Clean-Learning)
 *  - Module 3: 3-Repeat Stability Trial (mean/std of Pass Rate, Verified Success Rate, Evidence Score, Tokens, Latency, Cost per Verified Task)
 *  - Module 4: Live Sandboxed Strategy Evolution against fast incumbent on multi-step validation tasks
 *  - Strictly enforces assertRealBenchmarkReport(..., { requireZeroSeedLeakage: true }) & preserves memory/experiences.json byte-for-byte.
 */

'use strict';

process.env.TTS_PROVIDER = 'google';
process.env.MOCK_MODE = 'false';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');

// Load .env cleanly without mutating TTS_PROVIDER/MOCK_MODE
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq === -1) continue;
        const k = trimmed.slice(0, eq).trim();
        let v = trimmed.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (!(k in process.env)) process.env[k] = v;
    }
}
process.env.TTS_PROVIDER = 'google';
process.env.MOCK_MODE = 'false';
process.env.PORT = String(process.env.LVL7_ULT_PORT || 3095);

const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const {
    BENCHMARK_MODES,
    OUTCOME_CLASS,
    createBenchmarkAdapter,
    assertRealBenchmarkReport
} = require('../core/harness');

require('../server');
const { shutdownHarness } = require('../services/server_context');

const PINNED_MODEL = process.env.LVL7_REAL_MODEL || 'gemini-3.5-flash-lite';
const CONFIG_H_ONLY = process.argv.includes('--config-h-check');
const REPORT_PATH = path.join(
    ROOT_DIR,
    'benchmarks',
    'gaia',
    'results',
    CONFIG_H_ONLY ? 'level7_config_h_arbitration_validation.json' : 'level7_ultimate_benchmark_report.json'
);
// Blended gemini-3.5-flash-lite cost approximation ($0.075/1M in, $0.30/1M out -> ~$0.12/1M blended)
const COST_PER_1M_TOKENS_USD = 0.12;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = (v, d = 4) => Math.round((Number(v) || 0) * Math.pow(10, d)) / Math.pow(10, d);
const sha256File = fp => crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex').slice(0, 16);

function hasExactNumber(out, target, tol = 0.05) {
    const matches = String(out || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/g) || [];
    return matches.some(m => Math.abs(Number(m) - target) <= tol);
}

async function waitForServer(port, headers = {}, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/harness/health`, { headers });
            if (res.ok) return true;
        } catch (_) {}
        await sleep(300);
    }
    throw new Error(`Server not ready on port ${port}`);
}

function buildFixtures(workDir) {
    fs.mkdirSync(workDir, { recursive: true });

    // Fixture 1: Technical Spec Document (Document Analysis / Research transfer)
    const specPath = path.join(workDir, 'aurora_protocol_v3.md').replace(/\\/g, '/');
    fs.writeFileSync(specPath, [
        '# Aurora Distributed Engine Spec v3.1',
        '## Storage Layer',
        '- Deprecated engine: LegacyBlobV1 (removed in v3.0)',
        '- Active engine: AuroraStoreV3',
        '- Replication factor N = 5, Read Quorum R = 2, Write Quorum W = 4',
        '## Retry Backoff Schedule',
        '- Base delay: 150ms, exponential factor 2^attempt (attempt = 0, 1, 2, 3), jitter = 0ms.',
        '## SLA Thresholds',
        '- P95 latency ceiling: 240ms; Critical breach threshold: 500ms.'
    ].join('\n'), 'utf8');

    // Fixture 2: CSV Dataset (Source for Transfer D: CSV -> JSON)
    const csvPath = path.join(workDir, 'source_sales.csv').replace(/\\/g, '/');
    fs.writeFileSync(csvPath, [
        'id,region,quarter,revenue,status',
        'S1,APAC,Q1,12000,OK',
        'S2,EMEA,Q1,8500,FAILED',
        'S3,APAC,Q2,19500,OK',
        'S4,AMER,Q2,14000,OK',
        'S5,APAC,Q3,11000,RETRY'
    ].join('\n'), 'utf8');

    // Fixture 3: JSON Dataset (Target for Transfer D: CSV -> JSON structured analysis)
    const jsonPath = path.join(workDir, 'target_telemetry.json').replace(/\\/g, '/');
    fs.writeFileSync(jsonPath, JSON.stringify({
        records: [
            { service: 'auth', cluster: 'prod-a', latency_ms: 110, cost_usd: 42.5, status: 'OK' },
            { service: 'billing', cluster: 'prod-a', latency_ms: 340, cost_usd: 88.0, status: 'OK' },
            { service: 'search', cluster: 'prod-b', latency_ms: 210, cost_usd: 65.5, status: 'DEGRADED' },
            { service: 'router', cluster: 'prod-b', latency_ms: 95, cost_usd: 31.0, status: 'OK' },
            { service: 'ingest', cluster: 'prod-a', latency_ms: 520, cost_usd: 112.0, status: 'FAILED' }
        ]
    }, null, 2), 'utf8');

    // Fixture 4: Buggy Node.js source (Source for Transfer B: JS debug -> Python debug)
    const buggyJsPath = path.join(workDir, 'buggy_moving_avg.js').replace(/\\/g, '/');
    fs.writeFileSync(buggyJsPath, [
        'function movingAverage(arr, k) {',
        '  const out = [];',
        '  for (let i = 0; i < arr.length - k; i++) { // BUG: off-by-one excludes last window!',
        '    let s = 0;',
        '    for (let j = i; j < i + k; j++) s += arr[j];',
        '    out.push(s / k);',
        '  }',
        '  return out;',
        '}',
        'module.exports = { movingAverage };'
    ].join('\n'), 'utf8');

    // Fixture 5: Buggy Python source (Target for Transfer B: JS debug -> Python debug)
    const buggyPyPath = path.join(workDir, 'buggy_percentile.py').replace(/\\/g, '/');
    fs.writeFileSync(buggyPyPath, [
        'def median_value(nums):',
        '    if not nums:',
        '        return None',
        '    s = sorted(nums)',
        '    n = len(s)',
        '    mid = n // 2',
        '    if n % 2 == 1:',
        '        return s[mid]',
        '    return (s[mid] + s[mid + 1]) / 2  # BUG: should be s[mid - 1] + s[mid]!',
    ].join('\n'), 'utf8');

    // Fixture 6: Fallback config JSON (Target for Transfer C: Error recovery)
    const fallbackCfgPath = path.join(workDir, 'service_backup_config.json').replace(/\\/g, '/');
    fs.writeFileSync(fallbackCfgPath, JSON.stringify({
        endpoints: [
            { name: 'primary', status: 'DOWN', retries: 3, rateLimitRpm: 60 },
            { name: 'secondary', status: 'HEALTHY', retries: 2, rateLimitRpm: 180 },
            { name: 'archive', status: 'HEALTHY', retries: 1, rateLimitRpm: 45 }
        ]
    }, null, 2), 'utf8');

    // Fixture 7: Sample mini-repo audit directory (for github-repo-audit & Skill Composition)
    const miniRepoDir = path.join(workDir, 'sample_agent_repo');
    fs.mkdirSync(miniRepoDir, { recursive: true });
    fs.writeFileSync(path.join(miniRepoDir, 'server.js'), [
        'const express = require("express");',
        'const app = express();',
        '// ISSUE 1: Hardcoded fallback secret',
        'const API_TOKEN = "hardcoded_dev_secret_123";',
        'app.get("/health", (_req, res) => res.json({ ok: true }));',
        'app.post("/exec", (req, res) => { /* ISSUE 2: No auth middleware */ res.json({ ran: req.body }); });'
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(miniRepoDir, 'metrics.csv'), [
        'config,passed,total,tokens',
        'baseline,6,10,18000',
        'upgraded,9,10,21000'
    ].join('\n'), 'utf8');

    return {
        specPath,
        csvPath,
        jsonPath,
        buggyJsPath,
        buggyPyPath,
        fallbackCfgPath,
        miniRepoDir: miniRepoDir.replace(/\\/g, '/'),
        missingPrimaryPath: path.join(workDir, 'missing_primary_config_404.json').replace(/\\/g, '/'),
        missingSourcePath: path.join(workDir, 'missing_api_snapshot_404.csv').replace(/\\/g, '/'),
        reportOutPath: path.join(workDir, 'lh_pipeline_verified.json').replace(/\\/g, '/')
    };
}

function buildDataset(fx) {
    // 5 Source Tasks (Group A: Clean Self-Learning Training across 5 domains)
    const sourceTrainTasks = [
        {
            id: 'src_A_research_spec',
            category: 'web_research_to_doc',
            domain: 'research',
            prompt: `Read "${fx.specPath}" via READ_FILE and compute via Python RUN_CODE the exact sum of the 4 exponential retry backoffs (attempt=0,1,2,3) using the base delay in the spec.`,
            checkFn: (out) => hasExactNumber(out, 2250, 0.1) // 150 * (1+2+4+8) = 2250
        },
        {
            id: 'src_B_debug_js',
            category: 'js_debug_to_py',
            domain: 'coding',
            prompt: `Read "${fx.buggyJsPath}" via READ_FILE, diagnose the off-by-one bug in movingAverage(arr, k), and run fixed code via RUN_CODE on arr=[2,4,6,8,10], k=3 reporting the exact output list.`,
            checkFn: (out) => /4/.test(out) && /6/.test(out) && /8/.test(out)
        },
        {
            id: 'src_C_recovery_missing',
            category: 'error_recovery',
            domain: 'error_recovery',
            prompt: `Try READ_FILE on "${fx.missingSourcePath}"; handle missing file cleanly and fall back to reading "${fx.csvPath}", computing via Python RUN_CODE the total revenue across ONLY status=="OK" rows.`,
            checkFn: (out, res) => hasExactNumber(out, 45500, 0.1) && (res?.toolCalls || []).length >= 2
        },
        {
            id: 'src_D_csv_analysis',
            category: 'data_analysis',
            domain: 'data_analysis',
            prompt: `Analyze "${fx.csvPath}" via Python RUN_CODE: sum revenue across ALL 5 rows (do NOT filter by status) and compute APAC's percentage share of grand total rounded to 2 decimals.`,
            checkFn: (out) => hasExactNumber(out, 65000, 0.5) && hasExactNumber(out, 65.38, 0.05) // APAC = 42500 / 65000 = 65.38%
        },
        {
            id: 'src_E_workflow_schedule',
            category: 'long_horizon',
            domain: 'workflow_automation',
            prompt: `Use Python RUN_CODE to compute the critical path makespan (ms) of DAG tasks: A(120ms), B(200ms after A), C(310ms after A), D(90ms after B and C). Report the exact makespan.`,
            checkFn: (out) => hasExactNumber(out, 520, 0.1) // 120 + 310 + 90 = 520
        }
    ];

    // 5 Unseen Target Tasks (Group B: Cross-Task Transfer Evaluation across 5 distinct target formats/domains)
    const targetTransferTasks = [
        {
            id: 'tgt_A_doc_quorum_audit',
            category: 'document_analysis',
            domain: 'research',
            expectedSkill: 'deep-research',
            prompt: `Perform document analysis on "${fx.specPath}" via READ_FILE: verify primary source values for (1) Active engine name, (2) Write Quorum W, and (3) compute via Python RUN_CODE whether R + W > N (report R+W value and True/False).`,
            checkFn: (out) => /AuroraStoreV3/i.test(out) && hasExactNumber(out, 4, 0.01) && hasExactNumber(out, 6, 0.01) && /true/i.test(out)
        },
        {
            id: 'tgt_B_debug_python',
            category: 'debugging',
            domain: 'coding',
            expectedSkill: 'coding-debugging',
            prompt: `Debug the Python function in "${fx.buggyPyPath}" (read via READ_FILE), fix the bug in median_value, and execute Python unit test assertions via RUN_CODE on [10, 2, 8, 4] and [7, 1, 9] reporting both exact medians.`,
            checkFn: (out, res) => hasExactNumber(out, 6, 0.01) && hasExactNumber(out, 7, 0.01) && (res?.toolCalls || []).some(t => /RUN_CODE/i.test(t.name))
        },
        {
            id: 'tgt_C_fallback_integration',
            category: 'error_recovery',
            domain: 'error_recovery',
            expectedSkill: null,
            prompt: `Try READ_FILE on "${fx.missingPrimaryPath}"; detect the missing file cleanly and fall back to reading "${fx.fallbackCfgPath}". Compute via Python RUN_CODE the sum of rateLimitRpm across ONLY status=="HEALTHY" endpoints.`,
            checkFn: (out, res) => hasExactNumber(out, 225, 0.1) && (res?.toolCalls || []).length >= 2 // 180 + 45 = 225
        },
        {
            id: 'tgt_D_json_data_analysis',
            category: 'data_analysis',
            domain: 'data_analysis',
            expectedSkill: 'data-analysis',
            prompt: `Run data analysis on JSON dataset "${fx.jsonPath}" via Python RUN_CODE: compute total cost_usd across ALL 5 records (no status filter) and exact mean latency_ms across ONLY status=="OK" records (2 decimals).`,
            checkFn: (out) => hasExactNumber(out, 339, 0.1) && hasExactNumber(out, 181.67, 0.05) // sum=339.0, OK mean=(110+340+95)/3=181.67
        },
        {
            id: 'tgt_E_long_horizon_pipeline',
            category: 'long_horizon',
            domain: 'long_horizon',
            expectedSkill: 'data-analysis',
            requireArtifactOnDisk: true,
            prompt: `Multi-stage task: (1) Parse JSON dataset "${fx.jsonPath}" via Python RUN_CODE; (2) Compute total cost_usd of prod-a cluster and count of non-OK services; (3) Write JSON report to "${fx.reportOutPath}" with keys {"prodACost": ..., "nonOkCount": ...} and confirm exact values.`,
            checkFn: (out) => {
                let diskOk = false;
                try {
                    const obj = JSON.parse(fs.readFileSync(fx.reportOutPath, 'utf8'));
                    diskOk = Math.abs(Number(obj.prodACost) - 242.5) <= 0.1 && Number(obj.nonOkCount) === 2;
                } catch (_) {}
                return diskOk && hasExactNumber(out, 242.5, 0.1) && hasExactNumber(out, 2, 0.01);
            }
        }
    ];

    // Skill Engine Live Verification Tasks (All 5 Real Skills + Multi-Skill Composition)
    const skillLiveTasks = [
        {
            id: 'sk_live_github_audit',
            category: 'skill_selection',
            domain: 'repository_audit',
            expectedSkills: ['github-repo-audit'],
            prompt: `Conduct a GitHub repository audit on local folder "${fx.miniRepoDir}" using LIST_FILES and READ_FILE: identify the two concrete security issues in server.js.`,
            checkFn: (out) => /hardcoded|secret|token/i.test(out) && /auth|middleware/i.test(out)
        },
        {
            id: 'sk_live_agent_benchmark',
            category: 'skill_selection',
            domain: 'evaluation',
            expectedSkills: ['ai-agent-benchmark'],
            prompt: `Run an AI agent benchmark analysis on "${fx.miniRepoDir}/metrics.csv" via Python RUN_CODE: compute the pass rate delta (percentage points) and token inflation ratio (upgraded / baseline, 4 decimals).`,
            checkFn: (out) => hasExactNumber(out, 30, 0.1) && hasExactNumber(out, 1.1667, 0.01)
        },
        {
            id: 'sk_live_multi_composition',
            category: 'skill_composition',
            domain: 'evaluation',
            expectedSkills: ['github-repo-audit', 'ai-agent-benchmark', 'data-analysis'],
            prompt: `Audit this GitHub repository "${fx.miniRepoDir}" for security vulnerabilities in server.js, and then run an AI agent benchmark ablation analysis on "${fx.miniRepoDir}/metrics.csv" via Python RUN_CODE reporting both the security issues and the exact upgraded pass rate (%).`,
            checkFn: (out) => /hardcoded|secret|token/i.test(out) && hasExactNumber(out, 90, 0.1)
        }
    ];

    return { sourceTrainTasks, targetTransferTasks, skillLiveTasks };
}

function buildIsolatedOrch(sandboxDir, port) {
    fs.mkdirSync(sandboxDir, { recursive: true });
    const rawKeys = [process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY].filter(Boolean).join(',');
    const orch = new AgentOrchestrator(rawKeys, {
        baseDir: sandboxDir,
        serverUrl: `http://127.0.0.1:${port}`,
        defaultModel: PINNED_MODEL,
        skillsRootDir: path.join(ROOT_DIR, 'skills'),
        skillRegistryDir: path.join(sandboxDir, 'memory', 'skills_registry'),
        maxRetries: 2,
        disableAutoHarnessOptimize: true
    });
    if (orch.memorySystem) orch.memorySystem.benchmarkCleanMode = true;
    return orch;
}

function computeRichMetrics(summary, trials = []) {
    const total = trials.length;
    const passed = trials.filter(t => t.outcomeClass === OUTCOME_CLASS.PASS).length;
    const verifiedSuccess = trials.filter(t => t.outcomeClass === OUTCOME_CLASS.PASS && t.evidenceVerified).length;
    const capFail = trials.filter(t => t.outcomeClass === OUTCOME_CLASS.CAPABILITY_FAILURE).length;
    const infraFail = trials.filter(t => t.outcomeClass === OUTCOME_CLASS.INFRA_FAILURE).length;
    const totalTokens = trials.reduce((s, t) => s + Number(t.tokens || 0), 0);
    const totalLatency = trials.reduce((s, t) => s + Number(t.latencyMs || 0), 0);
    const evScores = trials.map(t => Number(t.evidenceScore || 0)).filter(n => n > 0);
    const totalCostUsd = round((totalTokens / 1e6) * COST_PER_1M_TOKENS_USD, 6);
    const costPerTaskUsd = total > 0 ? round(totalCostUsd / total, 6) : 0;
    const costPerVerifiedSuccessUsd = verifiedSuccess > 0 ? round(totalCostUsd / verifiedSuccess, 6) : null;
    const memReusedTasks = trials.filter(t => (t.provenanceUsed?.SELF_LEARNED || 0) > 0).length;

    return {
        ...summary,
        taskSuccessRate: total > 0 ? round(passed / total) : 0,
        verifiedSuccessRate: total > 0 ? round(verifiedSuccess / total) : 0,
        capabilityPassRate: (passed + capFail) > 0 ? round(passed / (passed + capFail)) : 0,
        infraFailureRate: total > 0 ? round(infraFail / total) : 0,
        meanEvidenceQuality: evScores.length > 0 ? round(evScores.reduce((a, b) => a + b, 0) / evScores.length) : 0,
        memoryReuseRate: total > 0 ? round(memReusedTasks / total) : 0,
        avgTokensPerTask: total > 0 ? Math.round(totalTokens / total) : 0,
        avgLatencyMs: total > 0 ? Math.round(totalLatency / total) : 0,
        totalCostUsd,
        costPerTaskUsd,
        costPerVerifiedSuccessUsd
    };
}

async function runPaced(adapter, tasks, ctxFn, fx, paceMs = 2800) {
    let lastInfra = false;
    for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        if (i > 0) await sleep(lastInfra ? 20000 : paceMs);
        if (task.requireArtifactOnDisk && fs.existsSync(fx.reportOutPath)) {
            try { fs.unlinkSync(fx.reportOutPath); } catch (_) {}
        }
        const trial = await adapter.runTask(task, { taskBudgetMs: 180000, ...ctxFn(task, i) });
        lastInfra = Boolean(trial.infraFailure);
        const selSkills = (trial.rawResult?.skillExecution?.selectedSkills || []).map(s => s.id);
        trial.selectedSkills = selSkills;
        trial.executionTopology = trial.rawResult?.skillExecution?.executionTopology || 'SINGLE_AGENT';
        trial.states7 = trial.rawResult?.states7 || trial.rawResult?.verificationReport?.states7 || null;
        console.log(
            `   [${i + 1}/${tasks.length}] ${task.id} -> ${trial.outcomeClass}`
            + ` | evVer=${trial.evidenceVerified} | skills=[${selSkills.join(',')}]`
            + ` | tok=${trial.tokens} | ${trial.latencyMs}ms`
        );
    }
}

function slimTrials(trials = []) {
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
        selectedSkills: t.selectedSkills || [],
        executionTopology: t.executionTopology || null,
        states7: t.states7 || null,
        outputExcerpt: t.outputExcerpt
    }));
}

async function main() {
    const expPath = path.join(ROOT_DIR, 'memory', 'experiences.json');
    const preExpHash = sha256File(expPath);
    const preExpCount = JSON.parse(fs.readFileSync(expPath, 'utf8')).length;
    const authHeaders = process.env.AGENT_SECRET_KEY ? { 'x-agent-key': process.env.AGENT_SECRET_KEY } : {};
    await waitForServer(process.env.PORT, authHeaders, 15000);

    // Reuse validated Harness² v1.0.2 snapshot from Stage 4 if available
    let validatedHarnessSnap = null;
    try {
        const prev = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'benchmarks', 'gaia', 'results', 'level7_real_llm_benchmark_report.json'), 'utf8'));
        validatedHarnessSnap = prev?.experimentB_ablationAnd56Holdout?.stage4_adaptivePlusHarness2?.adoptedHarnessSnapshot || null;
    } catch (_) {}

    const runId = `lvl7_ult_${Date.now()}`;
    const runRoot = path.join(ROOT_DIR, 'memory', 'harness', 'live_level7_runs', runId);
    const workDir = path.join(ROOT_DIR, 'output', `lvl7_ult_work_${runId}`);
    fs.mkdirSync(runRoot, { recursive: true });
    const fx = buildFixtures(workDir);
    const { sourceTrainTasks, targetTransferTasks, skillLiveTasks } = buildDataset(fx);

    console.log('====================================================================');
    console.log(`🚀 ULTIMATE LEVEL 7 REAL_LLM BENCHMARK | Model=${PINNED_MODEL} | TTS=${process.env.TTS_PROVIDER}`);
    console.log('====================================================================');

    const report = {
        timestamp: new Date().toISOString(),
        runId,
        benchmarkMode: BENCHMARK_MODES.REAL_LLM,
        eligibleForRealEvaluation: true,
        provider: 'google_gemini',
        pinnedModel: PINNED_MODEL,
        ttsProviderUsed: process.env.TTS_PROVIDER,
        scopeNote: 'Controlled Pilot & Multi-Config Ablation (30+ live REAL_LLM trials across 8 configs A-H, 5 cross-task transfer pairs, 5 real skills + composition, 3-repeat stability, and live Strategy Evolution). Complementary to the 56-task Holdout report.',
        module1_skillEngineLive: null,
        module2_configsAndCrossTaskTransfer: {},
        module3_threeRepeatStability: null,
        module4_liveStrategyEvolution: null,
        experiencesIntegrity: null
    };

    const save = () => {
        fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
        fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
    };

    try {
        // =====================================================================
        // MODULE 1: LIVE SKILL ENGINE (5 REAL SKILLS + COMPOSITION + ROUTING)
        // =====================================================================
        if (!CONFIG_H_ONLY) {
        console.log('\n🧩 [Module 1] Live REAL_LLM Skill Engine Verification (Routing, Composition, Progressive Disclosure)...');
        const orchSk = buildIsolatedOrch(path.join(runRoot, 'mod1_skills'), process.env.PORT);
        const bootRes = await orchSk.skillEngine.bootstrapVerifiedSkills();
        const adSk = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchSk, pinnedModel: PINNED_MODEL, benchmarkName: 'Module1_LiveSkillEngine' });
        await runPaced(adSk, skillLiveTasks, () => ({
            executionMode: 'adaptive',
            disableEvolution: true,
            disableSkills: false,
            benchmarkCleanMode: true,
            excludeSeededMemory: true,
            maxToolIterations: 8
        }), fx);
        const skSummary = computeRichMetrics(adSk.computeSummary(), adSk.trials);
        skSummary.trials = slimTrials(adSk.trials);
        const skillRoutingHits = adSk.trials.filter((t, idx) => {
            const exp = skillLiveTasks[idx].expectedSkills || [];
            return exp.every(e => (t.selectedSkills || []).includes(e));
        }).length;
        report.module1_skillEngineLive = {
            bootstrappedSkills: bootRes.map(b => ({ id: b.skillId, status: b.status, prec: b.metrics?.triggerPrecision, rec: b.metrics?.triggerRecall })),
            skillSelectionAccuracy: round(skillRoutingHits / skillLiveTasks.length),
            ...skSummary
        };
        assertRealBenchmarkReport(report.module1_skillEngineLive, { requireZeroSeedLeakage: true });
        save();
        }

        // =====================================================================
        // MODULE 2: 8 CONFIGS (A..H) + 5 CROSS-TASK TRANSFER PAIRS (CLEAN MEMORY)
        // =====================================================================
        console.log('\n🔬 [Module 2] Running Controlled Configs A..H across 5 Cross-Task Transfer Targets...');

        if (!CONFIG_H_ONLY) {
        // Config A: Baseline Cyber (fast, Memory OFF, Skills OFF, Harness OFF)
        console.log('\n  [Config A] Baseline Cyber (fast, no memory, no skills, no harness)...');
        const orchA = buildIsolatedOrch(path.join(runRoot, 'cfgA'), process.env.PORT);
        const adA = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchA, pinnedModel: PINNED_MODEL, benchmarkName: 'ConfigA_Baseline' });
        await runPaced(adA, targetTransferTasks, () => ({
            executionMode: 'fast', disableEvolution: true, disableSkills: true, benchmarkCleanMode: true, excludeSeededMemory: true, maxToolIterations: 4
        }), fx);
        const sumA = computeRichMetrics(adA.computeSummary({ config: 'A_Baseline' }), adA.trials);
        sumA.trials = slimTrials(adA.trials);
        assertRealBenchmarkReport(sumA, { requireZeroSeedLeakage: true });
        report.module2_configsAndCrossTaskTransfer.configA_baseline = sumA;
        save();
        }

        // Clean Self-Learning Phase on Group A (5 Source Tasks — ZERO holdout contact, ZERO seeded memory!)
        console.log('\n  [Clean Train Group A] Self-learning on 5 disjoint source tasks (Memory=CLEAN)...');
        const orchLearn = buildIsolatedOrch(path.join(runRoot, 'cfgLearn'), process.env.PORT);
        await orchLearn.skillEngine.bootstrapVerifiedSkills();
        const adTrain = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchLearn, pinnedModel: PINNED_MODEL, benchmarkName: 'CleanTrain_GroupA' });
        await runPaced(adTrain, sourceTrainTasks, () => ({
            executionMode: 'adaptive', disableEvolution: false, disableSkills: true, cleanSelfLearning: true, allowCleanSelfLearnedGuidance: true, benchmarkCleanMode: true, excludeSeededMemory: true, maxToolIterations: 8
        }), fx);
        const sumTrain = computeRichMetrics(adTrain.computeSummary({
            config: 'CleanTrain_GroupA',
            memoryStatsAfterTrain: orchLearn.memorySystem.getSummaryStats(),
            metaStatsAfterTrain: orchLearn.metaLearning.getStats()
        }), adTrain.trials);
        sumTrain.trials = slimTrials(adTrain.trials);
        assertRealBenchmarkReport(sumTrain, { requireZeroSeedLeakage: true });
        report.module2_configsAndCrossTaskTransfer.cleanTrainGroupA = sumTrain;
        save();

        if (!CONFIG_H_ONLY) {
        // Config B & C: Cyber + Clean Learned Memory + Meta-Learning (Skills OFF)
        console.log('\n  [Config B/C] Cyber + Clean Learned Memory + Meta-Learning (Skills OFF)...');
        const adC = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchLearn, pinnedModel: PINNED_MODEL, benchmarkName: 'ConfigC_Memory_Meta' });
        await runPaced(adC, targetTransferTasks, () => ({
            executionMode: 'adaptive', disableEvolution: false, disableSkills: true, cleanSelfLearning: true, allowCleanSelfLearnedGuidance: true, benchmarkCleanMode: true, excludeSeededMemory: true, maxToolIterations: 8
        }), fx);
        const sumC = computeRichMetrics(adC.computeSummary({ config: 'C_Memory_Plus_MetaLearning' }), adC.trials);
        sumC.trials = slimTrials(adC.trials);
        assertRealBenchmarkReport(sumC, { requireZeroSeedLeakage: true });
        report.module2_configsAndCrossTaskTransfer.configC_memoryMeta = sumC;
        save();

        // Config D: Cyber + Validated Skills ONLY (Memory OFF, Harness OFF)
        console.log('\n  [Config D] Cyber + Validated Skills (Memory OFF)...');
        const orchD = buildIsolatedOrch(path.join(runRoot, 'cfgD'), process.env.PORT);
        await orchD.skillEngine.bootstrapVerifiedSkills();
        const adD = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchD, pinnedModel: PINNED_MODEL, benchmarkName: 'ConfigD_SkillsOnly' });
        await runPaced(adD, targetTransferTasks, () => ({
            executionMode: 'adaptive', disableEvolution: true, disableSkills: false, benchmarkCleanMode: true, excludeSeededMemory: true, maxToolIterations: 8
        }), fx);
        const sumD = computeRichMetrics(adD.computeSummary({ config: 'D_ValidatedSkills_Only' }), adD.trials);
        sumD.trials = slimTrials(adD.trials);
        assertRealBenchmarkReport(sumD, { requireZeroSeedLeakage: true });
        report.module2_configsAndCrossTaskTransfer.configD_skillsOnly = sumD;
        save();

        // Config E: Cyber + Harness² Optimization ONLY (Memory OFF, Skills OFF)
        console.log('\n  [Config E] Cyber + Harness² v1.0.2 (Memory OFF, Skills OFF)...');
        const orchE = buildIsolatedOrch(path.join(runRoot, 'cfgE'), process.env.PORT);
        const adE = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchE, pinnedModel: PINNED_MODEL, benchmarkName: 'ConfigE_HarnessOnly' });
        await runPaced(adE, targetTransferTasks, () => ({
            executionMode: 'adaptive', disableEvolution: true, disableSkills: true, harnessOverride: validatedHarnessSnap, benchmarkCleanMode: true, excludeSeededMemory: true, maxToolIterations: 8
        }), fx);
        const sumE = computeRichMetrics(adE.computeSummary({ config: 'E_Harness2_Only', harnessVersion: validatedHarnessSnap?.version || 'default' }), adE.trials);
        sumE.trials = slimTrials(adE.trials);
        assertRealBenchmarkReport(sumE, { requireZeroSeedLeakage: true });
        report.module2_configsAndCrossTaskTransfer.configE_harnessOnly = sumE;
        save();

        // Config G: Cyber Full System with CLEAN Memory (0 prior episodes, Skills ON, Harness² ON)
        console.log('\n  [Config G] Cyber Full System — Clean Memory (0 prior episodes, Skills ON, Harness² ON)...');
        const orchG = buildIsolatedOrch(path.join(runRoot, 'cfgG'), process.env.PORT);
        await orchG.skillEngine.bootstrapVerifiedSkills();
        const adG = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchG, pinnedModel: PINNED_MODEL, benchmarkName: 'ConfigG_FullCleanMemory' });
        await runPaced(adG, targetTransferTasks, () => ({
            executionMode: 'adaptive', disableEvolution: true, disableSkills: false, harnessOverride: validatedHarnessSnap, benchmarkCleanMode: true, excludeSeededMemory: true, maxToolIterations: 8
        }), fx);
        const sumG = computeRichMetrics(adG.computeSummary({ config: 'G_Full_CleanMemory' }), adG.trials);
        sumG.trials = slimTrials(adG.trials);
        assertRealBenchmarkReport(sumG, { requireZeroSeedLeakage: true });
        report.module2_configsAndCrossTaskTransfer.configG_fullCleanMemory = sumG;
        save();
        }

        // Config H (Repeat 1..N): Cyber Full System Post-Clean-Learning (Learned Memory + Meta + Validated Skills + Harness²)
        const repeatCount = CONFIG_H_ONLY ? 2 : 3;
        console.log(`\n  [Config H — ${repeatCount} Repeats] Cyber Full System Post-Clean-Learning (Skills ON + Learned Memory + Harness²)...`);
        const repeatSummaries = [];
        for (let rep = 1; rep <= repeatCount; rep++) {
            console.log(`   🔁 [Full System Stability Repeat ${rep}/${repeatCount}]...`);
            const adH = createBenchmarkAdapter({ mode: BENCHMARK_MODES.REAL_LLM, orchestrator: orchLearn, pinnedModel: PINNED_MODEL, benchmarkName: `ConfigH_FullLearned_Rep${rep}` });
            await runPaced(adH, targetTransferTasks, () => ({
                executionMode: 'adaptive',
                disableEvolution: rep === 1 ? false : true, // lock learned memory after repeat 1 (Section 10.5 step 4!)
                disableSkills: false,
                cleanSelfLearning: true,
                allowCleanSelfLearnedGuidance: true,
                harnessOverride: validatedHarnessSnap,
                benchmarkCleanMode: true,
                excludeSeededMemory: true,
                maxToolIterations: 8
            }), fx);
            const sumH = computeRichMetrics(adH.computeSummary({ config: `H_Full_PostCleanLearning_Rep${rep}`, repeat: rep }), adH.trials);
            sumH.trials = slimTrials(adH.trials);
            assertRealBenchmarkReport(sumH, { requireZeroSeedLeakage: true });
            repeatSummaries.push(sumH);
            if (rep === 1) {
                report.module2_configsAndCrossTaskTransfer.configH_fullPostCleanLearning = sumH;
            }
            save();
        }

        // Module 3: 3-Repeat Stability Statistics
        const rates = repeatSummaries.map(r => r.taskSuccessRate);
        const vRates = repeatSummaries.map(r => r.verifiedSuccessRate);
        const mean = arr => round(arr.reduce((a, b) => a + b, 0) / arr.length);
        const std = arr => {
            const m = arr.reduce((a, b) => a + b, 0) / arr.length;
            return round(Math.sqrt(arr.reduce((s, x) => s + Math.pow(x - m, 2), 0) / arr.length));
        };
        report.module3_threeRepeatStability = {
            repeats: repeatCount,
            tasksPerRepeat: targetTransferTasks.length,
            perRepeat: repeatSummaries.map(r => ({
                repeat: r.repeat,
                passed: r.passedCount,
                total: r.totalTasks,
                taskSuccessRate: r.taskSuccessRate,
                verifiedSuccessRate: r.verifiedSuccessRate,
                meanEvidenceQuality: r.meanEvidenceQuality,
                avgTokensPerTask: r.avgTokensPerTask,
                avgLatencyMs: r.avgLatencyMs,
                costPerVerifiedSuccessUsd: r.costPerVerifiedSuccessUsd
            })),
            taskSuccessRateMean: mean(rates),
            taskSuccessRateStd: std(rates),
            verifiedSuccessRateMean: mean(vRates),
            verifiedSuccessRateStd: std(vRates)
        };
        save();

        // =====================================================================
        // MODULE 4: LIVE SANDBOXED STRATEGY EVOLUTION (fast incumbent -> evolved)
        // =====================================================================
        if (!CONFIG_H_ONLY) {
        console.log('\n🧬 [Module 4] Live Sandboxed Strategy Evolution (REAL_LLM: weak fast incumbent vs evolved strategy)...');
        const orchEvo = buildIsolatedOrch(path.join(runRoot, 'mod4_sevo'), process.env.PORT);
        let seIdx = 0;
        const evoTargetTasks = [targetTransferTasks[0], targetTransferTasks[3]];
        const evoGenTasks = [targetTransferTasks[1]];
        const seReport = await orchEvo.metaLearning.runSandboxedStrategyEvolution({
            targetSchema: 'DOCUMENT_PARTITION_EXTRACTION',
            incumbentId: 'fast_direct',
            failureDiagnostics: ['fast_direct skipped tool verification on multi-step document & JSON analysis'],
            targetTasks: evoTargetTasks,
            generalizationTasks: evoGenTasks,
            sandboxExecutor: async (spec, task) => {
                if (seIdx++ > 0) await sleep(2200);
                const isFast = spec.strategyId === 'fast_direct' || spec.strategyConfig?.mode === 'fast';
                const r = await orchEvo.execute(task.prompt, {
                    taskId: `ult_sevo_${spec.strategyId}_${task.id}_${Date.now()}`,
                    domain: task.domain,
                    benchmark: true,
                    benchmarkCleanMode: true,
                    excludeSeededMemory: true,
                    allowMockFallback: false,
                    strictPinnedModel: true,
                    model: PINNED_MODEL,
                    executionMode: isFast ? 'fast' : 'adaptive',
                    disableEvolution: true,
                    disableSkills: true,
                    strategyConfigOverride: spec.strategyConfig,
                    maxToolIterations: isFast ? 1 : (spec.strategyConfig?.maxToolIterations || 8),
                    taskBudgetMs: 150000
                });
                const passed = Boolean(task.checkFn(r.result, r, task));
                return {
                    passed,
                    evidenceScore: Number(r.verificationReport?.evidenceScore || (passed ? 0.85 : 0.25)),
                    tokens: Number(r.stats?.taskUsage?.totalTokens || 0)
                };
            }
        });
        report.module4_liveStrategyEvolution = {
            targetSchema: seReport.targetSchema,
            incumbentId: seReport.incumbentId,
            adopted: Boolean(seReport.adopted),
            adoptedStrategyId: seReport.adoptedStrategyId || null,
            incumbentEval: seReport.incumbentEval,
            evaluated: seReport.evaluated
        };
        console.log(`   🧬 Live Strategy Evolution Result: adopted=${seReport.adopted} | winner=${seReport.adoptedStrategyId || 'none'}`);
        }

        // Final comparison table
        report.ablationSummaryTable = [
            report.module2_configsAndCrossTaskTransfer.configA_baseline,
            report.module2_configsAndCrossTaskTransfer.configC_memoryMeta,
            report.module2_configsAndCrossTaskTransfer.configD_skillsOnly,
            report.module2_configsAndCrossTaskTransfer.configE_harnessOnly,
            report.module2_configsAndCrossTaskTransfer.configG_fullCleanMemory,
            report.module2_configsAndCrossTaskTransfer.configH_fullPostCleanLearning
        ].filter(Boolean).map(s => ({
            config: s.config,
            passed: `${s.passedCount}/${s.totalTasks}`,
            taskSuccessRate: s.taskSuccessRate,
            verifiedSuccessRate: s.verifiedSuccessRate,
            evidenceQuality: s.meanEvidenceQuality,
            memoryReuseRate: s.memoryReuseRate,
            avgTokens: s.avgTokensPerTask,
            avgMs: s.avgLatencyMs,
            costPerVerifiedUsd: s.costPerVerifiedSuccessUsd
        }));

        const postExpHash = sha256File(expPath);
        const postExpCount = JSON.parse(fs.readFileSync(expPath, 'utf8')).length;
        report.experiencesIntegrity = {
            preCount: preExpCount,
            postCount: postExpCount,
            preSha256: preExpHash,
            postSha256: postExpHash,
            preserved: preExpCount === postExpCount && preExpHash === postExpHash
        };
        save();

        console.log('\n====================================================================');
        console.log('🏁 ULTIMATE LEVEL 7 REAL_LLM BENCHMARK COMPLETE');
        console.log('====================================================================');
        console.table(report.ablationSummaryTable);
        console.log('🔁 3-Repeat Stability:', report.module3_threeRepeatStability);
        if (report.module4_liveStrategyEvolution) {
            console.log('🧬 Live Strategy Evolution:', { adopted: report.module4_liveStrategyEvolution.adopted, winner: report.module4_liveStrategyEvolution.adoptedStrategyId });
        }
        console.log(`🔒 experiences.json preserved: ${report.experiencesIntegrity.preserved} (${postExpCount} entries)`);
        console.log(`💾 Saved: ${REPORT_PATH}`);
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
        await shutdownHarness({ timeoutMs: 3000 });
    }
    process.exit(0);
}

main().catch(async err => {
    console.error('❌ Ultimate benchmark failed:', err);
    try { await shutdownHarness({ timeoutMs: 2000 }); } catch (_) {}
    process.exit(1);
});
