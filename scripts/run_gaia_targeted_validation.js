#!/usr/bin/env node
/**
 * scripts/run_gaia_targeted_validation.js
 * Targeted Live REAL_LLM GAIA Level 2 & Level 3 Validation through /api/v2/execute.
 *  - ZERO changes to scoring.py (grades strictly via benchmarks/gaia/runner/scoring.py)
 *  - ZERO seed leakage (benchmarkCleanMode=true, excludeSeededMemory=true)
 *  - ZERO mock fallback (allowMockFallback=false)
 *  - TTS_PROVIDER=google (NEVER triggers ElevenLabs TTS)
 */

'use strict';

process.env.TTS_PROVIDER = 'google';
process.env.MOCK_MODE = 'false';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');

// Safe zero-dependency .env loader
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
process.env.PORT = String(process.env.GAIA_VAL_PORT || 3096);

require('../server');
const { getOrchestrator, shutdownHarness } = require('../services/server_context');
const { BENCHMARK_MODES, OUTCOME_CLASS, sanitizeProviderEvidence } = require('../core/harness');
const { redactSecrets } = require('../core/evolution/SecurityGovernance');

const REPORT_PATH = path.join(ROOT_DIR, 'benchmarks', 'gaia', 'results', 'level7_gaia_targeted_validation.json');

// Representative 10-task sample spanning GAIA L2 & L3 holdout + prior failure classes:
// numeric constraint/calculation, audio transcription, visual/png, pandas CSV/Excel, GitHub/web multi-hop, ISBN logic
const TARGETED_GAIA_IDS = [
    // Level 2 (5 tasks)
    '023e9d44-96ae-4eed-b912-244ee8c3b994', // Holdout L2: bottle deposit math (failed in iter73: 8.25 vs 8)
    '08f3a05f-5947-4089-a4c4-d4bcfaa6b7a0', // Holdout L2: Newton method 0-indexed n
    '2b3ef98c-cc05-450b-a719-711aee40ac65', // Holdout L2: .mp3 audio anagram (failed in iter73)
    '7619a514-5fa8-43ef-9143-83b66a43d7a4', // Holdout L2: GitHub numpy.polynomial date (failed in iter73)
    'df6561b2-7ee5-4540-baab-5095f742716a', // L2: .png visual inspection
    // Level 3 (5 tasks)
    '384d0dd8-e8a4-4cfe-963c-d37f256e7662', // L3: PubChem compound query via urllib/API
    '56db2318-640f-477a-a82f-bc93ad13e882', // Holdout L3: custom ISBN checksum & column transpose
    '72c06643-a2fa-4186-aa5c-9ec33ae9b445', // L3: Freon-12 thermodynamic volume (failed in iter73: complex root leak)
    '8d46b8d6-b38a-47ff-ac74-cda14cf2d19b', // Holdout L3: penguins CSV + Wikipedia upper estimates
    'c526d8d6-5987-4da9-b24c-83466fa172f3'  // L3: Excel .xlsx Michaelis-Menten velocity
];

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function sha256File(fp) {
    return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex').slice(0, 16);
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
    throw new Error(`Server did not become healthy on port ${port}`);
}

/**
 * Call official scoring.py (read-only) to extract FINAL ANSWER and grade strictly against ground truth.
 */
function gradeWithScoringPy(rawOutput, expectedAnswer) {
    const payload = JSON.stringify({ raw_output: String(rawOutput || ''), expected: String(expectedAnswer || '') });
    const pyScript = [
        'import json, sys',
        `sys.path.insert(0, r'${path.join(ROOT_DIR, 'benchmarks', 'gaia', 'runner').replace(/\\/g, '\\\\')}')`,
        'from scoring import extract_final_answer, compare_answers',
        'data = json.loads(sys.stdin.read())',
        'pred = extract_final_answer(data["raw_output"])',
        'ok = bool(compare_answers(pred, data["expected"]))',
        'print(json.dumps({"extracted": pred, "passed": ok}, ensure_ascii=False))'
    ].join('\n');

    const stdout = execFileSync('python', ['-c', pyScript], {
        input: payload,
        encoding: 'utf8',
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
    });
    return JSON.parse(stdout.trim());
}

async function main() {
    const args = process.argv.slice(2);
    const modelArg = (args.find(a => a.startsWith('--model=')) || '').split('=')[1] || process.env.GAIA_VAL_MODEL || '';
    const limitArg = Number((args.find(a => a.startsWith('--limit=')) || '').split('=')[1] || 0);
    const idsArg = (args.find(a => a.startsWith('--ids=')) || '').split('=')[1] || '';
    const idPrefixes = idsArg ? idsArg.split(',').map(s => s.trim()).filter(Boolean) : null;
    const outPath = idPrefixes ? REPORT_PATH.replace(/\.json$/, '_probe.json') : REPORT_PATH;

    const expPath = path.join(ROOT_DIR, 'memory', 'experiences.json');
    const preExpHash = fs.existsSync(expPath) ? sha256File(expPath) : null;
    const preExpCount = fs.existsSync(expPath) ? JSON.parse(fs.readFileSync(expPath, 'utf8')).length : 0;

    const authHeaders = { 'Content-Type': 'application/json' };
    if (process.env.AGENT_SECRET_KEY) authHeaders['x-agent-key'] = process.env.AGENT_SECRET_KEY;

    await waitForServer(process.env.PORT, authHeaders, 15000);
    const { globalOrchestrator } = getOrchestrator();
    if (!globalOrchestrator || globalOrchestrator.fetch) {
        throw new Error('Global orchestrator missing or contaminated with mock fetch!');
    }
    // Zero seed leakage on live GAIA validation
    if (globalOrchestrator.memorySystem) {
        globalOrchestrator.memorySystem.benchmarkCleanMode = true;
    }

    const tasksList = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'benchmarks', 'gaia', 'data', 'tasks_for_agent.json'), 'utf8'));
    const groundTruth = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'benchmarks', 'gaia', 'data', 'ground_truth_evaluator.json'), 'utf8'));
    const iter73 = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'benchmarks', 'gaia', 'results', 'iteration_73_live.json'), 'utf8'));
    const iter73Map = new Map((iter73.results || []).map(r => [r.task_id, r]));

    const selectedTasks = TARGETED_GAIA_IDS
        .filter(id => !idPrefixes || idPrefixes.some(p => id.startsWith(p)))
        .map(id => tasksList.find(t => t.task_id === id))
        .filter(Boolean)
        .slice(0, limitArg > 0 ? limitArg : TARGETED_GAIA_IDS.length);

    console.log('====================================================================');
    console.log(`🎯 TARGETED GAIA L2/L3 LIVE VALIDATION (${selectedTasks.length} tasks)`);
    console.log(`   Endpoint: http://127.0.0.1:${process.env.PORT}/api/v2/execute | TTS=${process.env.TTS_PROVIDER}`);
    console.log(`   Model Override: ${modelArg || 'NONE (live router default, strictPinnedModel=false)'}`);
    console.log('====================================================================');

    const trials = [];
    let lastInfra = false;

    for (let i = 0; i < selectedTasks.length; i++) {
        const task = selectedTasks[i];
        const gt = groundTruth[task.task_id] || {};
        const prev = iter73Map.get(task.task_id) || null;

        if (i > 0) await sleep(lastInfra ? 12000 : 2000);

        const reqBody = {
            task: task.question,
            useCache: false,
            useGrounding: false,
            context: {
                taskId: `gaia_val_${task.task_id}_${Date.now()}`,
                benchmark: 'GAIA',
                level: task.level,
                benchmarkCleanMode: true,
                excludeSeededMemory: true,
                allowMockFallback: false,
                strictPinnedModel: Boolean(modelArg),
                ...(modelArg ? { model: modelArg } : {}),
                attachment: task.attachment_path || undefined,
                workerId: 0,
                totalWorkers: 1,
                enableConsensus: false,
                taskBudgetMs: 240000
            }
        };

        const t0 = Date.now();
        let respJson = null;
        let httpStatus = 0;
        let netError = null;
        try {
            const resp = await fetch(`http://127.0.0.1:${process.env.PORT}/api/v2/execute`, {
                method: 'POST',
                headers: authHeaders,
                body: JSON.stringify(reqBody),
                signal: AbortSignal.timeout(260000)
            });
            httpStatus = resp.status;
            respJson = await resp.json().catch(() => ({}));
        } catch (err) {
            netError = err.message;
        }
        const latencyMs = Date.now() - t0;

        const rawOutput = String(respJson?.result || '');
        const isInfra = Boolean(
            netError
            || httpStatus === 429
            || httpStatus === 503
            || httpStatus >= 500
            || respJson?.infraFailure
            || respJson?.quotaDeferred
        );

        let grade = { extracted: '', passed: false };
        if (!isInfra && rawOutput) {
            grade = gradeWithScoringPy(rawOutput, gt.final_answer || '');
        }

        const outcomeClass = isInfra
            ? OUTCOME_CLASS.INFRA_FAILURE
            : (grade.passed ? OUTCOME_CLASS.PASS : OUTCOME_CLASS.CAPABILITY_FAILURE);

        lastInfra = isInfra;

        const evidence = sanitizeProviderEvidence(respJson?.llmCallEvidence || []);
        const row = {
            taskId: task.task_id,
            level: task.level,
            fileName: task.file_name || null,
            priorIter73Result: prev ? { extracted: prev.extracted, isCorrect: prev.is_correct } : null,
            outcomeClass,
            passed: outcomeClass === OUTCOME_CLASS.PASS,
            infraFailure: isInfra,
            httpStatus,
            error: netError || respJson?.error || null,
            modelUsed: respJson?.modelUsed || respJson?.stats?.model || null,
            llmCallEvidence: evidence,
            expectedAnswer: String(gt.final_answer || ''),
            extractedAnswer: grade.extracted,
            tokens: Number(respJson?.stats?.taskUsage?.totalTokens || respJson?.stats?.totalTokens || 0),
            latencyMs,
            legacyExperiencesLoaded: Number(respJson?.evolutionSummary?.legacyExperiencesCount || 0),
            outputExcerpt: redactSecrets(rawOutput).slice(0, 300)
        };
        trials.push(row);

        console.log(
            `[${i + 1}/${selectedTasks.length}] L${task.level} ${task.task_id.slice(0, 8)} (${task.file_name || 'no-file'})`
            + ` -> ${row.outcomeClass} | pred="${row.extractedAnswer}" vs exp="${row.expectedAnswer}" | ${latencyMs}ms | tok=${row.tokens}`
        );

        // Incremental save
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify({ trials }, null, 2), 'utf8');
    }

    const postExpHash = fs.existsSync(expPath) ? sha256File(expPath) : null;
    const postExpCount = fs.existsSync(expPath) ? JSON.parse(fs.readFileSync(expPath, 'utf8')).length : 0;

    const l2Trials = trials.filter(t => t.level === 2);
    const l3Trials = trials.filter(t => t.level === 3);
    const passes = trials.filter(t => t.outcomeClass === OUTCOME_CLASS.PASS).length;
    const capFails = trials.filter(t => t.outcomeClass === OUTCOME_CLASS.CAPABILITY_FAILURE).length;
    const infraFails = trials.filter(t => t.outcomeClass === OUTCOME_CLASS.INFRA_FAILURE).length;

    const finalReport = {
        timestamp: new Date().toISOString(),
        benchmarkMode: BENCHMARK_MODES.REAL_LLM,
        eligibleForRealEvaluation: true,
        ttsProviderUsed: process.env.TTS_PROVIDER,
        summary: {
            total: trials.length,
            passed: passes,
            capabilityFailures: capFails,
            infraFailures: infraFails,
            rawPassRate: trials.length > 0 ? Math.round((passes / trials.length) * 10000) / 10000 : 0,
            capabilityPassRate: (passes + capFails) > 0 ? Math.round((passes / (passes + capFails)) * 10000) / 10000 : 0,
            l2Passed: `${l2Trials.filter(t => t.passed).length}/${l2Trials.length}`,
            l3Passed: `${l3Trials.filter(t => t.passed).length}/${l3Trials.length}`
        },
        experiencesIntegrity: {
            preCount: preExpCount,
            postCount: postExpCount,
            preSha256: preExpHash,
            postSha256: postExpHash,
            preserved: preExpCount === postExpCount && preExpHash === postExpHash
        },
        trials
    };

    fs.writeFileSync(outPath, JSON.stringify(finalReport, null, 2), 'utf8');
    console.log('\n🏁 GAIA Targeted Validation Summary:', finalReport.summary);
    console.log(`🔒 experiences.json preserved: ${finalReport.experiencesIntegrity.preserved}`);
    console.log(`💾 Saved: ${outPath}`);

    await shutdownHarness({ timeoutMs: 3000 });
    process.exit(0);
}

main().catch(async (err) => {
    console.error('❌ GAIA validation error:', err);
    try { await shutdownHarness({ timeoutMs: 2000 }); } catch (_) {}
    process.exit(1);
});
