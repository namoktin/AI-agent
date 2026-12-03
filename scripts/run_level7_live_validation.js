#!/usr/bin/env node
/**
 * scripts/run_level7_live_validation.js
 * Real Live Google Gemini API (gemini-3.5-flash-lite) Validation:
 *  - Boots local Express server on isolated port 3099 with TTS_PROVIDER=google
 *  - Compares Baseline (no Level 7 Memory/NCL/Meta-Learning) vs Full Level 7 (sandboxed in os.tmpdir())
 *  - Verifies real tool execution (RUN_CODE, READ_FILE, WRITE_FILE, WEB_SEARCH/READ_URL),
 *    cross-domain principle transfer, 4-state Verification Report, token usage, cost, and infra failures.
 *  - Preserves production memory/experiences.json (49 entries) and prod memory/evolution/.
 */

'use strict';

process.env.TTS_PROVIDER = 'google';
process.env.PORT = String(process.env.LIVE_LVL7_PORT || 3099);

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const BASE_DIR = path.resolve(__dirname, '..');
const envPath = path.join(BASE_DIR, '.env');
if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx > 0) {
            const k = trimmed.slice(0, idx).trim();
            const v = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
            if (!(k in process.env)) process.env[k] = v;
        }
    }
}
process.env.TTS_PROVIDER = 'google';
process.env.PORT = String(process.env.LIVE_LVL7_PORT || 3099);

require(path.join(BASE_DIR, 'server'));

const { AgentOrchestrator } = require(path.join(BASE_DIR, 'agents', 'AgentOrchestrator'));
const { shutdownHarness } = require(path.join(BASE_DIR, 'services', 'server_context'));

const RESULTS_PATH = path.join(BASE_DIR, 'benchmarks', 'gaia', 'results', 'level7_live_validation_report.json');
const PINNED_MODEL = process.env.LIVE_LVL7_MODEL || 'gemini-3.5-flash-lite';
const PRICE_INPUT_PER_1M = 0.075;
const PRICE_OUTPUT_PER_1M = 0.30;

function sha256File(p) {
    if (!fs.existsSync(p)) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

async function waitForServer(port, headers = {}, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const r = await fetch(`http://127.0.0.1:${port}/api/evolution/status`, { headers });
            if (r.ok) return true;
        } catch (_) {}
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error(`Live server on port ${port} did not respond within ${timeoutMs}ms`);
}

function getApiKeysFromEnv() {
    const combined = [process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY]
        .filter(Boolean)
        .join(',');
    return Array.from(new Set(combined.split(',').map(s => s.trim()).filter(Boolean)));
}

async function main() {
    const expPath = path.join(BASE_DIR, 'memory', 'experiences.json');
    const beforeExpHash = sha256File(expPath);

    const headers = {};
    if (process.env.AGENT_SECRET_KEY) headers['x-agent-key'] = process.env.AGENT_SECRET_KEY;

    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'lvl7_live_'));
    const scratchDir = path.join(BASE_DIR, 'workspace', '_live_lvl7_tmp');
    fs.mkdirSync(scratchDir, { recursive: true });
    const artifactTarget = path.join(scratchDir, 'pkg_summary.json').replace(/\\/g, '/');

    const keys = getApiKeysFromEnv();
    console.log(`🌐 Starting Live Level 7 Validation (Model=${PINNED_MODEL} strictPinned | Keys=${keys.length} | Port=${process.env.PORT})`);
    await waitForServer(process.env.PORT, headers);

    const orch = new AgentOrchestrator({
        baseDir: sandbox,
        serverUrl: `http://127.0.0.1:${process.env.PORT}`,
        geminiApiKeys: keys,
        disableAutoHarnessOptimize: true
    });

    const neutralBaselineOverlay = {
        candidateId: 'live_baseline',
        components: {
            systemPrompts: { developer: '', adaptivePrefix: '' },
            guardrails: { rules: [] },
            toolGuidance: { hints: [] },
            memoryPolicies: { injectAdaptiveExperiences: false }
        }
    };

    const trainTask = {
        id: 'live_train_1',
        domain: 'astrophysics_stats',
        prompt: 'Use Python via RUN_CODE to compute exact harmonic mean and population variance of [10.5, 22.0, 35.5, 48.0] rounded to 4 decimal places. Report exact numeric results clearly.',
        expectedRegex: /19\.7\d|203\.1/i
    };

    const liveTasks = [
        {
            id: 'live_transfer_quant',
            category: 'cross_task_generalization',
            domain: 'financial_risk_unseen',
            prompt: 'Compute exact sample standard deviation and median of [14.2, 19.8, 22.5, 31.0, 27.5] to 4 decimal places using Python RUN_CODE. Include exact numeric values in your final answer.',
            expectedRegex: /6\.5609/
        },
        {
            id: 'live_coding_verify',
            category: 'coding_debugging',
            domain: 'algorithms',
            prompt: 'Write a JavaScript function findPeak(nums) returning the index of a peak element cleanly handling [1] and [5,3,1], execute Node.js unit assertions via RUN_CODE printing PEAK_TESTS_PASS, and provide working code.',
            expectedRegex: /PEAK_TESTS_PASS/
        },
        {
            id: 'live_tool_artifact',
            category: 'tool_use',
            domain: 'workspace_ops',
            requireArtifact: artifactTarget,
            prompt: `Read package.json via READ_FILE, extract version and scripts count using RUN_CODE, and write JSON {"name":..., "version":..., "scriptsCount":...} to "${artifactTarget}" via WRITE_FILE.`,
            expectedRegex: /scriptsCount|10\.1\.0|cyber-agent/i
        },
        {
            id: 'live_web_evidence',
            category: 'evidence_verification',
            domain: 'network_standards',
            prompt: 'Search using WEB_SEARCH and READ_URL to identify which IETF RFC originally introduced HTTP Status Code 429 (Too Many Requests) and cite the retrieved URL cleanly.',
            expectedRegex: /6585/
        }
    ];

    const results = {
        generatedAt: new Date().toISOString(),
        model: PINNED_MODEL,
        keyCount: keys.length,
        trainingStep: null,
        pairedComparisons: []
    };

    try {
        // 1. Live Level 7 Training Run (Populates 6-Layer Memory + NCL + Meta-Learning Transfer Principle)
        console.log('\n📚 Running Live Training Task to populate Level 7 Memory & Meta-Learning...');
        const tTrain = Date.now();
        const trainRes = await orch.execute(trainTask.prompt, {
            taskId: trainTask.id,
            domain: trainTask.domain,
            executionMode: 'adaptive',
            model: PINNED_MODEL,
            strictPinnedModel: true,
            requireEvidence: true,
            disableAutoHarnessOptimize: true,
            maxToolIterations: 8
        });
        results.trainingStep = {
            taskId: trainTask.id,
            latencyMs: Date.now() - tTrain,
            success: Boolean(trainRes.success),
            infraFailure: Boolean(trainRes.infraFailure),
            evidenceVerified: Boolean(trainRes.verificationReport?.evidenceVerified),
            evidenceScore: trainRes.verificationReport?.evidenceScore ?? null,
            episodeId: trainRes.evolutionSummary?.episodeId || null,
            metaLearned: Boolean(trainRes.evolutionSummary?.metaLearned),
            memoryAfterTrain: orch.evolutionEngine.memorySystem.getSummaryStats(),
            principlesAfterTrain: orch.evolutionEngine.metaLearning._readPrinciples().length
        };
        console.log('   Training Done:', JSON.stringify({
            ok: results.trainingStep.success,
            ev: results.trainingStep.evidenceVerified,
            score: results.trainingStep.evidenceScore,
            principles: results.trainingStep.principlesAfterTrain,
            infra: results.trainingStep.infraFailure
        }));

        // 2. Interleaved Paired Evaluation: Baseline (no Evolution) vs Full Level 7 on UNSEEN tasks
        for (const task of liveTasks) {
            if (task.requireArtifact && fs.existsSync(task.requireArtifact)) {
                try { fs.unlinkSync(task.requireArtifact); } catch (_) {}
            }
            console.log(`\n🔬 Live Task [${task.id}] Baseline (No Evolution/Harness)...`);
            const tB = Date.now();
            const baseRes = await orch.execute(task.prompt, {
                taskId: `base_${task.id}`,
                domain: task.domain,
                executionMode: 'adaptive',
                model: PINNED_MODEL,
                strictPinnedModel: true,
                disableEvolution: true,
                disableAutoHarnessOptimize: true,
                harnessOverride: neutralBaselineOverlay,
                maxToolIterations: 6
            });
            const latB = Date.now() - tB;

            if (task.requireArtifact && fs.existsSync(task.requireArtifact)) {
                try { fs.unlinkSync(task.requireArtifact); } catch (_) {}
            }
            console.log(`🚀 Live Task [${task.id}] Full Level 7...`);
            const tL = Date.now();
            const lvlRes = await orch.execute(task.prompt, {
                taskId: `lvl7_${task.id}`,
                domain: task.domain,
                executionMode: 'adaptive',
                model: PINNED_MODEL,
                strictPinnedModel: true,
                requireEvidence: true,
                disableAutoHarnessOptimize: true,
                maxToolIterations: 8
            });
            const latL = Date.now() - tL;

            const extractMetrics = (r, lat) => {
                const tok = Number(r.stats?.totalTokens || 0);
                const pTok = Number(r.stats?.taskUsage?.promptTokens || Math.round(tok * 0.8));
                const oTok = Number(r.stats?.taskUsage?.candidatesTokens || Math.round(tok * 0.2));
                const artifactOk = !task.requireArtifact || fs.existsSync(task.requireArtifact);
                return {
                    success: Boolean(r.success && task.expectedRegex.test(String(r.result || '')) && artifactOk),
                    infraFailure: Boolean(r.infraFailure),
                    evidenceVerified: Boolean(r.verificationReport?.evidenceVerified),
                    evidenceScore: r.verificationReport?.evidenceScore ?? null,
                    falseSuccessDetected: Boolean(r.verificationReport?.falseSuccessDetected),
                    toolsCount: (r.toolCalls || []).length,
                    memoryRetrievedCount: r.evolutionSummary?.memoryRetrievedCount ?? 0,
                    transferPrinciplesCount: r.evolutionSummary?.transferPrinciplesCount ?? 0,
                    tokens: tok,
                    costUsd: Math.round(((pTok / 1e6) * PRICE_INPUT_PER_1M + (oTok / 1e6) * PRICE_OUTPUT_PER_1M) * 1e6) / 1e6,
                    latencyMs: lat,
                    outputExcerpt: String(r.result || '').slice(0, 220)
                };
            };

            const bM = extractMetrics(baseRes, latB);
            const lM = extractMetrics(lvlRes, latL);
            console.log(`   Baseline: pass=${bM.success} ev=${bM.evidenceVerified} (${bM.evidenceScore}) tok=${bM.tokens} lat=${bM.latencyMs}ms infra=${bM.infraFailure}`);
            console.log(`   Level 7 : pass=${lM.success} ev=${lM.evidenceVerified} (${lM.evidenceScore}) mem=${lM.memoryRetrievedCount} transfer=${lM.transferPrinciplesCount} tok=${lM.tokens} lat=${lM.latencyMs}ms infra=${lM.infraFailure}`);
            results.pairedComparisons.push({ taskId: task.id, category: task.category, baseline: bM, level7: lM });
        }

        const afterExpHash = sha256File(expPath);
        results.experiencesPreserved = beforeExpHash === afterExpHash;

        fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true });
        fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
        console.log(`\n✅ Live validation report saved to ${RESULTS_PATH}`);
        console.log(`🔒 experiences.json preserved: ${results.experiencesPreserved}`);
    } finally {
        try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch (_) {}
        await shutdownHarness({ timeoutMs: 3000 });
        process.exit(0);
    }
}

main().catch(async err => {
    console.error('❌ Live validation error:', err);
    try { await shutdownHarness({ timeoutMs: 2000 }); } catch (_) {}
    process.exit(1);
});
