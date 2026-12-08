/**
 * scripts/run_v6_live_verification.js
 * Real-LLM live verification script for Cyber Agent Pro v6 on weak model (gemini-3.5-flash-lite).
 * Runs TWO real end-to-end tasks through /api/v2/execute:
 *   1. Simple knowledge question: "What is the capital of France?"
 *   2. Hard coding task: O(1) LRU Cache saved to disk + unit tests executed + verified report
 * NEVER uses ElevenLabs TTS (forces TTS_PROVIDER=google) and preserves memory/experiences.json byte-for-byte.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) {
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (k && !(k in process.env)) process.env[k] = v;
        }
    }
}
const PORT = 3966;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const MODEL = 'gemini-3.5-flash-lite';
const EXP_PATH = path.join(ROOT, 'memory', 'experiences.json');
const TEMP_LRU_FILE = path.join(ROOT, 'temp_v6_lru_cache.js');
const OUT_JSON = path.join(ROOT, 'benchmarks', 'v6_live_verification_results.json');

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitForServer(url, timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`${url}/api/v2/stats`);
            if (res.ok) return true;
        } catch (_) {}
        await new Promise(r => setTimeout(r, 350));
    }
    throw new Error(`Server failed to start at ${url} within ${timeoutMs}ms`);
}

function extractFirstCodeBlock(md = '') {
    const m = String(md || '').match(/```(?:js|javascript)?\s*\r?\n([\s\S]*?)```/i);
    return m ? m[1].trim() : '';
}

function normalizeCodeLines(src = '') {
    return String(src || '')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean);
}

async function main() {
    if (!process.env.GEMINI_API_KEY && !process.env.GEMINI_API_KEYS) {
        console.error('❌ Missing GEMINI_API_KEY / GEMINI_API_KEYS in .env — cannot run live verification.');
        process.exit(1);
    }

    const expSnapshot = fs.existsSync(EXP_PATH) ? fs.readFileSync(EXP_PATH) : null;
    const expHashBefore = expSnapshot ? sha256(expSnapshot) : null;
    const isolatedOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-v6-live-out-'));
    if (fs.existsSync(TEMP_LRU_FILE)) fs.unlinkSync(TEMP_LRU_FILE);

    const serverLogs = [];
    const serverProc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            OUTPUT_DIR: isolatedOutDir,
            TTS_PROVIDER: 'google',
            GEMINI_MODEL: MODEL,
            WEAK_MODEL_MODE: 'true'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    serverProc.stdout.on('data', d => serverLogs.push(d.toString()));
    serverProc.stderr.on('data', d => serverLogs.push(d.toString()));

    const headers = { 'Content-Type': 'application/json' };
    if (process.env.AGENT_SECRET_KEY) {
        headers['x-agent-key'] = process.env.AGENT_SECRET_KEY;
    }

    const report = {
        timestamp: new Date().toISOString(),
        modelPinned: MODEL,
        platform: process.platform,
        nodeVersion: process.version,
        ttsProvider: 'google',
        simpleTest: null,
        hardLruTest: null,
        serverLogHighlights: []
    };

    try {
        await waitForServer(BASE_URL, 25000);
        console.log(`✅ Live test server ready at ${BASE_URL} (model=${MODEL}, TTS_PROVIDER=google)`);

        // =====================================================================
        // LIVE TEST 1: Simple Knowledge Question
        // =====================================================================
        console.log('\n🧪 [LIVE 1/2] Running Simple Question: "What is the capital of France?"...');
        const t1 = Date.now();
        const r1 = await fetch(`${BASE_URL}/api/v2/execute`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                task: 'What is the capital of France?',
                useCache: false,
                context: {
                    model: MODEL,
                    strictPinnedModel: true,
                    weakModelMode: true
                }
            })
        });
        const j1 = await r1.json();
        const dt1 = Date.now() - t1;
        const usage1 = j1?.stats?.taskUsage || {};
        const models1 = Array.from(new Set((j1?.llmCallEvidence || []).map(e => e.model).filter(Boolean)));
        report.simpleTest = {
            question: 'What is the capital of France?',
            success: Boolean(j1?.success),
            mode: j1?.mode || null,
            answer: String(j1?.result || '').trim(),
            containsParis: /\bParis\b/i.test(String(j1?.result || '')),
            promptTokens: Number(usage1.promptTokens || 0),
            completionTokens: Number(usage1.completionTokens || 0),
            totalTokens: Number(usage1.totalTokens || j1?.stats?.totalTokens || 0),
            llmCalls: Number(usage1.callsCount || (j1?.llmCallEvidence || []).length || 0),
            latencyMs: dt1,
            modelUsed: j1?.modelUsed || models1[0] || null,
            modelsSeen: models1,
            qualityScore: j1?.qualityScore ?? null,
            verificationStatus: j1?.verificationReport?.verificationStatus || null,
            evidenceScore: j1?.verificationReport?.evidenceScore ?? null,
            evidenceVerified: j1?.verificationReport?.evidenceVerified ?? null
        };
        console.log('📊 [LIVE 1 RESULT]:', JSON.stringify(report.simpleTest, null, 2));

        // =====================================================================
        // LIVE TEST 2: Hard Coding Task (O(1) LRU Cache + Tests on Disk)
        // =====================================================================
        console.log('\n🧪 [LIVE 2/2] Running Hard Coding Task: O(1) LRU Cache...');
        const lruPrompt = 'Implement an O(1) LRU Cache in JavaScript (class LRUCache with constructor(capacity), get(key), put(key, value)) and save it to temp_v6_lru_cache.js. Include comprehensive self-running unit tests (using Node assert) at the bottom of temp_v6_lru_cache.js verifying get/put, O(1) eviction order, key update recency, and capacity=1 edge case. Run temp_v6_lru_cache.js to confirm all tests pass, then provide a concise report quoting the exact code from temp_v6_lru_cache.js.';
        const logStartIdx = serverLogs.length;
        const t2 = Date.now();
        const r2 = await fetch(`${BASE_URL}/api/v2/execute`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                task: lruPrompt,
                useCache: false,
                context: {
                    model: MODEL,
                    strictPinnedModel: true,
                    weakModelMode: true,
                    taskBudgetMs: 180000
                }
            })
        });
        const j2 = await r2.json();
        const dt2 = Date.now() - t2;
        const usage2 = j2?.stats?.taskUsage || {};
        const models2 = Array.from(new Set((j2?.llmCallEvidence || []).map(e => e.model).filter(Boolean)));
        const task2Logs = serverLogs.slice(logStartIdx).join('');
        const usedForbiddenUpgradeModel = /gemini-3\.6-flash|gemini-3-flash-preview/i.test(task2Logs)
            || models2.some(m => /gemini-3\.6-flash|gemini-3-flash-preview/i.test(m));

        // Independently verify disk file (check isolatedOutDir date folders + ROOT) & run it with node
        let actualDiskFile = fs.existsSync(TEMP_LRU_FILE) ? TEMP_LRU_FILE : null;
        if (!actualDiskFile && fs.existsSync(isolatedOutDir)) {
            const scanDir = (dir) => {
                for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                    const p = path.join(dir, ent.name);
                    if (ent.isDirectory()) {
                        const found = scanDir(p);
                        if (found) return found;
                    } else if (ent.name === 'temp_v6_lru_cache.js') {
                        return p;
                    }
                }
                return null;
            };
            actualDiskFile = scanDir(isolatedOutDir);
        }
        const diskFileExists = Boolean(actualDiskFile && fs.existsSync(actualDiskFile));
        let diskCode = '';
        let independentTestExitCode = null;
        let independentTestStdout = '';
        let independentTestStderr = '';
        if (diskFileExists) {
            diskCode = fs.readFileSync(actualDiskFile, 'utf8');
            const nodeRun = spawnSync(process.execPath, [actualDiskFile], {
                cwd: path.dirname(actualDiskFile),
                encoding: 'utf8',
                timeout: 15000
            });
            independentTestExitCode = nodeRun.status;
            independentTestStdout = String(nodeRun.stdout || '').trim().slice(0, 500);
            independentTestStderr = String(nodeRun.stderr || '').trim().slice(0, 500);
        }

        const quotedCode = extractFirstCodeBlock(j2?.result || '');
        const diskLines = normalizeCodeLines(diskCode);
        const quotedLines = normalizeCodeLines(quotedCode);
        let matchedLineRatio = 0;
        if (diskLines.length > 0 && quotedLines.length > 0) {
            const diskSet = new Set(diskLines);
            const hits = quotedLines.filter(l => diskSet.has(l)).length;
            matchedLineRatio = Number((hits / quotedLines.length).toFixed(3));
        }

        report.hardLruTest = {
            task: 'O(1) LRU Cache (JavaScript + unit tests)',
            success: Boolean(j2?.success),
            mode: j2?.mode || null,
            promptTokens: Number(usage2.promptTokens || 0),
            completionTokens: Number(usage2.completionTokens || 0),
            totalTokens: Number(usage2.totalTokens || j2?.stats?.totalTokens || 0),
            llmCalls: Number(usage2.callsCount || (j2?.llmCallEvidence || []).length || 0),
            latencyMs: dt2,
            modelUsed: j2?.modelUsed || models2[0] || null,
            modelsSeen: models2,
            usedForbiddenUpgradeModel,
            readFileGroundTruthLogged: /FinalSynthesis READ_FILE GroundTruth/i.test(task2Logs),
            qualityScore: j2?.qualityScore ?? null,
            verificationStatus: j2?.verificationReport?.verificationStatus || null,
            evidenceScore: j2?.verificationReport?.evidenceScore ?? null,
            evidenceVerified: j2?.verificationReport?.evidenceVerified ?? null,
            toolCalls: j2?.toolCalls || [],
            diskFileExists,
            diskBytes: diskCode.length,
            independentTestExitCode,
            independentTestStdout,
            independentTestStderr,
            quotedCodeLineMatchRatio: matchedLineRatio,
            responsePreview: String(j2?.result || '').slice(0, 600)
        };
        report.serverLogHighlights = task2Logs
            .split(/\r?\n/)
            .filter(l => /FinalSynthesis|SimpleFastPath|Self-Debug|AdaptiveLoop|ModelRouter|Finalize|READ_FILE/i.test(l))
            .slice(0, 30);

        console.log('📊 [LIVE 2 RESULT]:', JSON.stringify(report.hardLruTest, null, 2));

        fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
        fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2), 'utf8');
        console.log(`\n💾 Saved live verification results to ${OUT_JSON}`);
    } finally {
        try { serverProc.kill('SIGTERM'); } catch (_) {}
        await new Promise(r => setTimeout(r, 800));
        try { if (!serverProc.killed) serverProc.kill('SIGKILL'); } catch (_) {}

        // Clean up temp LRU file & isolated output dir and preserve memory/experiences.json byte-for-byte
        try { if (fs.existsSync(TEMP_LRU_FILE)) fs.unlinkSync(TEMP_LRU_FILE); } catch (_) {}
        try { fs.rmSync(isolatedOutDir, { recursive: true, force: true }); } catch (_) {}
        if (expSnapshot) {
            const after = fs.existsSync(EXP_PATH) ? fs.readFileSync(EXP_PATH) : null;
            if (!after || sha256(after) !== expHashBefore) {
                fs.writeFileSync(EXP_PATH, expSnapshot);
                console.log('🛡️ Restored memory/experiences.json to exact pre-test snapshot.');
            }
        }
    }
}

main().catch(err => {
    console.error('❌ Live verification script failed:', err);
    process.exit(1);
});
