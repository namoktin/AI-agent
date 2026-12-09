/**
 * scripts/run_v61_live_verification.js
 * Live verification for Cyber Agent Pro v6.1:
 *  Part A: Live server started WITHOUT GEMINI_API_KEY -> verifies /api/assistant/tasks, /briefing,
 *          /integrations, /api/google/* (GOOGLE_OAUTH_NOT_CONFIGURED) and /api/assistant/message (MESSAGE_NOT_CONFIGURED).
 *  Part B: Live server started WITH GEMINI_API_KEY (.env, TTS_PROVIDER=google) -> verifies
 *          /api/assistant/integrations reads accurate status AND /api/v2/execute still works cleanly.
 * NEVER sends real WhatsApp messages and NEVER calls ElevenLabs TTS.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EXP_PATH = path.join(ROOT, 'memory', 'experiences.json');
const OUT_JSON = path.join(ROOT, 'benchmarks', 'v61_live_verification_results.json');

function loadDotEnv(filePath) {
    const out = {};
    if (!fs.existsSync(filePath)) return out;
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq > 0) {
            out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        }
    }
    return out;
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitForHealth(url, timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`${url}/api/assistant/integrations`);
            if (res.ok) return true;
        } catch (_) {}
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error(`Server at ${url} did not become ready within ${timeoutMs}ms`);
}

async function stopProc(proc) {
    if (!proc) return;
    try { proc.kill('SIGTERM'); } catch (_) {}
    await new Promise(r => setTimeout(r, 600));
    try { if (!proc.killed) proc.kill('SIGKILL'); } catch (_) {}
}

async function main() {
    const expSnap = fs.existsSync(EXP_PATH) ? fs.readFileSync(EXP_PATH) : null;
    const expHash = expSnap ? sha256(expSnap) : null;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-v61-live-'));
    const envVars = loadDotEnv(path.join(ROOT, '.env'));

    const report = {
        timestamp: new Date().toISOString(),
        platform: process.platform,
        nodeVersion: process.version,
        ttsProvider: 'google',
        keylessServerLive: null,
        withKeyServerLive: null
    };

    try {
        // =====================================================================
        // PART A: Live Server WITHOUT GEMINI_API_KEY
        // =====================================================================
        const portA = 3972;
        const urlA = `http://127.0.0.1:${portA}`;
        const procA = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
            cwd: ROOT,
            env: {
                ...process.env,
                PORT: String(portA),
                TTS_PROVIDER: 'google',
                GEMINI_API_KEY: '',
                GEMINI_API_KEYS: '',
                AGENT_SECRET_KEY: '',
                GOOGLE_CLIENT_ID: '',
                GOOGLE_CLIENT_SECRET: '',
                GOOGLE_OAUTH_ACCESS_TOKEN: '',
                GOOGLE_OAUTH_REFRESH_TOKEN: '',
                GMAIL_OAUTH_ACCESS_TOKEN: '',
                GOOGLE_GMAIL_REFRESH_TOKEN: '',
                GCAL_OAUTH_ACCESS_TOKEN: '',
                GOOGLE_CALENDAR_REFRESH_TOKEN: '',
                WHATSAPP_TOKEN: '',
                PHONE_NUMBER_ID: '',
                WHATSAPP_PHONE_NUMBER_ID: '',
                PERSONAL_ASSISTANT_STORE: path.join(tmpDir, 'store_keyless.json'),
                GOOGLE_OAUTH_TOKEN_FILE: path.join(tmpDir, 'oauth_keyless.json')
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });

        try {
            await waitForHealth(urlA);
            const tPost = await (await fetch(`${urlA}/api/assistant/tasks`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'Live keyless task v6.1', priority: 'high' })
            })).json();
            const briefing = await (await fetch(`${urlA}/api/assistant/briefing`)).json();
            const integrations = await (await fetch(`${urlA}/api/assistant/integrations`)).json();
            const googleStatus = await (await fetch(`${urlA}/api/google/status`)).json();
            const gmailRes = await fetch(`${urlA}/api/google/gmail/inbox`);
            const gmailJson = await gmailRes.json();
            const calRes = await fetch(`${urlA}/api/google/calendar/today`);
            const calJson = await calRes.json();
            const msgRes = await fetch(`${urlA}/api/assistant/message`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: '+84901234567', text: 'Do not send without config' })
            });
            const msgJson = await msgRes.json();

            report.keylessServerLive = {
                geminiKeyConfigured: false,
                addTaskSuccess: Boolean(tPost.success),
                createdTaskTitle: tPost.task?.title || null,
                briefingSuccess: Boolean(briefing.success),
                briefingOpenTasks: briefing.briefing?.counts?.openTasks ?? null,
                integrationsSuccess: Boolean(integrations.success),
                gmailStatus: integrations.integrations?.gmail?.status || null,
                calendarStatus: integrations.integrations?.calendar?.status || null,
                messagingStatus: integrations.integrations?.messaging?.status || null,
                googleStatusEndpoint: googleStatus.status || null,
                gmailInboxHttpStatus: gmailRes.status,
                gmailInboxCode: gmailJson.code || null,
                calendarTodayHttpStatus: calRes.status,
                calendarTodayCode: calJson.code || null,
                messageHttpStatus: msgRes.status,
                messageCode: msgJson.code || null,
                messageSent: Boolean(msgJson.sent)
            };
            console.log('📊 [LIVE PART A — KEYLESS SERVER]:', JSON.stringify(report.keylessServerLive, null, 2));
        } finally {
            await stopProc(procA);
        }

        // =====================================================================
        // PART B: Live Server WITH GEMINI_API_KEY
        // =====================================================================
        const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEYS || envVars.GEMINI_API_KEY || envVars.GEMINI_API_KEYS);
        if (hasGeminiKey) {
            const portB = 3973;
            const urlB = `http://127.0.0.1:${portB}`;
            const procB = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
                cwd: ROOT,
                env: {
                    ...process.env,
                    ...envVars,
                    PORT: String(portB),
                    TTS_PROVIDER: 'google',
                    GEMINI_MODEL: 'gemini-3.5-flash-lite',
                    WEAK_MODEL_MODE: 'true',
                    PERSONAL_ASSISTANT_STORE: path.join(tmpDir, 'store_withkey.json'),
                    GOOGLE_OAUTH_TOKEN_FILE: path.join(tmpDir, 'oauth_withkey.json')
                },
                stdio: ['ignore', 'pipe', 'pipe']
            });

            const headersB = { 'Content-Type': 'application/json' };
            if (envVars.AGENT_SECRET_KEY) headersB['x-agent-key'] = envVars.AGENT_SECRET_KEY;

            try {
                await waitForHealth(urlB);
                const intB = await (await fetch(`${urlB}/api/assistant/integrations`, { headers: headersB })).json();
                const gStatB = await (await fetch(`${urlB}/api/google/status`, { headers: headersB })).json();
                const tStart = Date.now();
                const execRes = await (await fetch(`${urlB}/api/v2/execute`, {
                    method: 'POST',
                    headers: headersB,
                    body: JSON.stringify({
                        task: 'What is the capital of France?',
                        useCache: false,
                        context: { model: 'gemini-3.5-flash-lite', strictPinnedModel: true, weakModelMode: true }
                    })
                })).json();
                const execLatencyMs = Date.now() - tStart;

                report.withKeyServerLive = {
                    geminiKeyConfigured: true,
                    integrationsSuccess: Boolean(intB.success),
                    gmailStatus: intB.integrations?.gmail?.status || null,
                    calendarStatus: intB.integrations?.calendar?.status || null,
                    messagingStatus: intB.integrations?.messaging?.status || null,
                    googleStatusEndpoint: gStatB.status || null,
                    simpleQuestionLive: {
                        success: Boolean(execRes.success),
                        mode: execRes.mode || null,
                        answer: String(execRes.result || '').trim(),
                        promptTokens: Number(execRes?.stats?.taskUsage?.promptTokens || 0),
                        latencyMs: execLatencyMs,
                        qualityScore: execRes.qualityScore ?? null,
                        verificationStatus: execRes?.verificationReport?.verificationStatus || null
                    }
                };
                console.log('📊 [LIVE PART B — WITH-KEY SERVER]:', JSON.stringify(report.withKeyServerLive, null, 2));
            } finally {
                await stopProc(procB);
            }
        } else {
            report.withKeyServerLive = { skipped: true, reason: 'GEMINI_API_KEY not present in local .env' };
        }

        fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
        fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2), 'utf8');
        console.log(`\n💾 Saved v6.1 live verification results to ${OUT_JSON}`);
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
        if (expSnap) {
            const after = fs.existsSync(EXP_PATH) ? fs.readFileSync(EXP_PATH) : null;
            if (!after || sha256(after) !== expHash) {
                fs.writeFileSync(EXP_PATH, expSnap);
                console.log('🛡️ Restored memory/experiences.json to exact pre-test snapshot.');
            }
        }
    }
}

main().catch(err => {
    console.error('❌ v6.1 live verification failed:', err);
    process.exit(1);
});
