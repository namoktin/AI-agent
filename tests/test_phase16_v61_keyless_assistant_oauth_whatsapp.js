/**
 * Suite 53: Phase 16 — Cyber Agent Pro v6.1 Verification
 *  1. Real HTTP server started WITHOUT GEMINI_API_KEY:
 *     POST /api/assistant/tasks, GET /api/assistant/tasks, POST /api/assistant/notes,
 *     POST /api/assistant/reminders, GET /api/assistant/briefing, GET /api/assistant/integrations,
 *     POST /api/v2/execute ("Morning briefing") -> ALL return success:true with 0 LLM tokens!
 *  2. Real HTTP server WITHOUT GEMINI_API_KEY — Google OAuth unconfigured endpoints:
 *     /api/google/status, /api/google/auth, /api/google/gmail/inbox, /api/google/calendar/today
 *     return GOOGLE_OAUTH_NOT_CONFIGURED with ZERO fabricated emails/events.
 *  3. Real HTTP server WITHOUT GEMINI_API_KEY — WhatsApp unconfigured endpoint:
 *     POST /api/assistant/message returns MESSAGE_NOT_CONFIGURED (sent:false, zero fake sends).
 *  4. GoogleOAuthClient full OAuth2 flow + CSRF state check + auto-refresh + Gmail/Calendar API parsing (mock fetch).
 *  5. WhatsAppClient Meta Cloud API payload contract & validation (mock fetch — ZERO live sends).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { GoogleOAuthClient } = require('../core/assistant/GoogleOAuthClient');
const { WhatsAppClient } = require('../core/assistant/WhatsAppClient');

const ROOT = path.resolve(__dirname, '..');
const KEYLESS_PORT = 3971;
const KEYLESS_URL = `http://127.0.0.1:${KEYLESS_PORT}`;

async function waitForKeylessServer(url, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`${url}/api/assistant/integrations`);
            if (res.ok) return true;
        } catch (_) {}
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error(`Keyless server failed to start at ${url} within ${timeoutMs}ms`);
}

async function runTests() {
    console.log('🧪 [Suite 53] Starting Phase 16 v6.1 Keyless Assistant, Google OAuth2 & WhatsApp Tests...\n');
    let passed = 0;
    const total = 5;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-v61-suite53-'));
    const tempAssistantStore = path.join(tmpDir, 'assistant_store.json');
    const tempOAuthFile = path.join(tmpDir, 'google_tokens.json');
    let serverProc = null;

    try {
        // Boot REAL server.js WITHOUT GEMINI_API_KEY, WITHOUT Google OAuth, WITHOUT WhatsApp tokens
        serverProc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
            cwd: ROOT,
            env: {
                ...process.env,
                PORT: String(KEYLESS_PORT),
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
                PERSONAL_ASSISTANT_STORE: tempAssistantStore,
                GOOGLE_OAUTH_TOKEN_FILE: tempOAuthFile
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });

        await waitForKeylessServer(KEYLESS_URL, 20000);

        // =====================================================================
        // TEST 1: Keyless Local Personal Assistant HTTP E2E (0 GEMINI_API_KEY)
        // =====================================================================
        {
            const tRes = await fetch(`${KEYLESS_URL}/api/assistant/tasks`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'Keyless v6.1 local task', priority: 'high' })
            });
            const tJson = await tRes.json();
            assert.strictEqual(tRes.status, 200);
            assert.strictEqual(tJson.success, true, `POST /api/assistant/tasks failed: ${JSON.stringify(tJson)}`);
            assert.strictEqual(tJson.task.title, 'Keyless v6.1 local task');

            const listRes = await fetch(`${KEYLESS_URL}/api/assistant/tasks?status=open`);
            const listJson = await listRes.json();
            assert.strictEqual(listJson.success, true);
            assert.strictEqual(listJson.count, 1);

            const nRes = await fetch(`${KEYLESS_URL}/api/assistant/notes`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'Offline Note', content: 'Works with zero Gemini key' })
            });
            assert.strictEqual((await nRes.json()).success, true);

            const rRes = await fetch(`${KEYLESS_URL}/api/assistant/reminders`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message: 'Check morning briefing' })
            });
            assert.strictEqual((await rRes.json()).success, true);

            const bRes = await fetch(`${KEYLESS_URL}/api/assistant/briefing`);
            const bJson = await bRes.json();
            assert.strictEqual(bRes.status, 200);
            assert.strictEqual(bJson.success, true);
            assert.strictEqual(bJson.briefing.counts.openTasks, 1);
            assert.ok(bJson.briefing.markdown.includes('Keyless v6.1 local task'));

            const iRes = await fetch(`${KEYLESS_URL}/api/assistant/integrations`);
            const iJson = await iRes.json();
            assert.strictEqual(iRes.status, 200);
            assert.strictEqual(iJson.success, true);
            assert.strictEqual(iJson.integrations.gmail.connected, false);
            assert.strictEqual(iJson.integrations.gmail.status, 'GOOGLE_OAUTH_NOT_CONFIGURED');
            assert.strictEqual(iJson.integrations.calendar.status, 'GOOGLE_OAUTH_NOT_CONFIGURED');
            assert.strictEqual(iJson.integrations.messaging.status, 'MESSAGE_NOT_CONFIGURED');

            // Even /api/v2/execute local assistant command succeeds without GEMINI_API_KEY (0 LLM tokens!)
            const execRes = await fetch(`${KEYLESS_URL}/api/v2/execute`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ task: 'Morning briefing' })
            });
            const execJson = await execRes.json();
            assert.strictEqual(execRes.status, 200);
            assert.strictEqual(execJson.success, true);
            assert.strictEqual(execJson.mode, 'personal_assistant_local');
            assert.strictEqual(execJson.stats.totalTokens, 0);

            console.log('✅ [TEST 1] Keyless server (0 GEMINI_API_KEY): tasks, notes, reminders, briefing, integrations & /api/v2/execute local PA all PASS');
            passed++;
        }

        // =====================================================================
        // TEST 2: Google OAuth Unconfigured Guards (Zero Fabricated Mail/Events)
        // =====================================================================
        {
            const stRes = await fetch(`${KEYLESS_URL}/api/google/status`);
            const stJson = await stRes.json();
            assert.strictEqual(stRes.status, 200);
            assert.strictEqual(stJson.success, true);
            assert.strictEqual(stJson.connected, false);
            assert.strictEqual(stJson.status, 'GOOGLE_OAUTH_NOT_CONFIGURED');

            const authRes = await fetch(`${KEYLESS_URL}/api/google/auth`, { redirect: 'manual' });
            const authJson = await authRes.json();
            assert.strictEqual(authRes.status, 503);
            assert.strictEqual(authJson.success, false);
            assert.strictEqual(authJson.code, 'GOOGLE_OAUTH_NOT_CONFIGURED');

            const gmRes = await fetch(`${KEYLESS_URL}/api/google/gmail/inbox`);
            const gmJson = await gmRes.json();
            assert.strictEqual(gmRes.status, 503);
            assert.strictEqual(gmJson.success, false);
            assert.strictEqual(gmJson.code, 'GOOGLE_OAUTH_NOT_CONFIGURED');
            assert.deepStrictEqual(gmJson.messages, []);

            const calRes = await fetch(`${KEYLESS_URL}/api/google/calendar/today`);
            const calJson = await calRes.json();
            assert.strictEqual(calRes.status, 503);
            assert.strictEqual(calJson.success, false);
            assert.strictEqual(calJson.code, 'GOOGLE_OAUTH_NOT_CONFIGURED');
            assert.deepStrictEqual(calJson.events, []);

            console.log('✅ [TEST 2] Google OAuth unconfigured endpoints return GOOGLE_OAUTH_NOT_CONFIGURED with 0 fabricated mail/events');
            passed++;
        }

        // =====================================================================
        // TEST 3: WhatsApp Messaging Unconfigured Guard (Zero Fake Sends)
        // =====================================================================
        {
            const msgRes = await fetch(`${KEYLESS_URL}/api/assistant/message`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: '+84901234567', text: 'Hello test' })
            });
            const msgJson = await msgRes.json();
            assert.strictEqual(msgRes.status, 503);
            assert.strictEqual(msgJson.success, false);
            assert.strictEqual(msgJson.sent, false);
            assert.strictEqual(msgJson.code, 'MESSAGE_NOT_CONFIGURED');

            const badRes = await fetch(`${KEYLESS_URL}/api/assistant/message`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: 'abc', text: '' })
            });
            const badJson = await badRes.json();
            assert.strictEqual(badRes.status, 400);
            assert.strictEqual(badJson.code, 'INVALID_RECIPIENT');

            console.log('✅ [TEST 3] POST /api/assistant/message returns MESSAGE_NOT_CONFIGURED (sent:false) & validates recipient');
            passed++;
        }

        // =====================================================================
        // TEST 4: GoogleOAuthClient Exchange, Auto-Refresh, Gmail & Calendar API
        // =====================================================================
        {
            const prevId = process.env.GOOGLE_CLIENT_ID;
            const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
            process.env.GOOGLE_CLIENT_ID = 'unit-test-google-client-id';
            process.env.GOOGLE_CLIENT_SECRET = 'unit-test-google-client-secret';

            const calls = [];
            const mockGoogleFetch = async (url, opts = {}) => {
                calls.push({ url, method: opts.method || 'GET', body: opts.body || null, headers: opts.headers || {} });
                if (url === 'https://oauth2.googleapis.com/token') {
                    const params = new URLSearchParams(opts.body);
                    if (params.get('grant_type') === 'authorization_code') {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                access_token: 'initial_access_tok',
                                refresh_token: 'real_refresh_tok_local',
                                expires_in: 3600,
                                scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly'
                            })
                        };
                    }
                    if (params.get('grant_type') === 'refresh_token') {
                        assert.strictEqual(params.get('refresh_token'), 'real_refresh_tok_local');
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                access_token: 'refreshed_access_tok_v2',
                                expires_in: 3600
                            })
                        };
                    }
                }
                if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages?')) {
                    assert.strictEqual(opts.headers.Authorization, 'Bearer refreshed_access_tok_v2');
                    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'm1', threadId: 't1' }] }) };
                }
                if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages/m1')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            id: 'm1',
                            threadId: 't1',
                            snippet: 'Quarterly roadmap review at 10 AM',
                            payload: {
                                headers: [
                                    { name: 'From', value: 'boss@example.com' },
                                    { name: 'Subject', value: 'Roadmap Review' },
                                    { name: 'Date', value: 'Wed, 09 Dec 2026 08:00:00 +0700' }
                                ]
                            }
                        })
                    };
                }
                if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/primary/events?')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            items: [{
                                id: 'ev1',
                                summary: 'Architecture Sync',
                                start: { dateTime: '2026-12-09T10:00:00+07:00' },
                                end: { dateTime: '2026-12-09T11:00:00+07:00' }
                            }]
                        })
                    };
                }
                throw new Error(`Unexpected URL in Google mock: ${url}`);
            };

            try {
                const tokenPath = path.join(tmpDir, 'oauth_unit_tokens.json');
                const gc = new GoogleOAuthClient(tmpDir, { tokenFile: tokenPath, fetch: mockGoogleFetch, port: 3000 });
                const auth = gc.buildAuthUrl();
                assert.strictEqual(auth.ok, true);
                assert.ok(auth.authUrl.includes('accounts.google.com/o/oauth2/v2/auth'));
                assert.ok(auth.authUrl.includes('access_type=offline'));

                // CSRF protection rejects forged state
                const badCb = await gc.handleCallback({ code: 'abc', state: 'forged_state' });
                assert.strictEqual(badCb.ok, false);
                assert.strictEqual(badCb.code, 'INVALID_OAUTH_STATE');

                // Valid callback stores refresh token locally
                const okCb = await gc.handleCallback({ code: 'valid_code_123', state: auth.state });
                assert.strictEqual(okCb.ok, true);
                assert.strictEqual(okCb.hasRefreshToken, true);
                assert.ok(fs.existsSync(tokenPath), 'Token file must be saved locally');

                // Force token expiry -> verify automatic refresh_token exchange before Gmail API call!
                const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
                saved.expiry_date = Date.now() - 5000;
                fs.writeFileSync(tokenPath, JSON.stringify(saved), 'utf8');

                const inbox = await gc.getGmailInbox({ maxResults: 5 });
                assert.strictEqual(inbox.count, 1);
                assert.strictEqual(inbox.messages[0].subject, 'Roadmap Review');
                assert.strictEqual(inbox.messages[0].from, 'boss@example.com');

                const cal = await gc.getCalendarToday();
                assert.strictEqual(cal.count, 1);
                assert.strictEqual(cal.events[0].summary, 'Architecture Sync');

                console.log('✅ [TEST 4] GoogleOAuthClient: CSRF state, code exchange, auto-refresh on expiry, Gmail & Calendar API parsing PASS');
                passed++;
            } finally {
                if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = prevId;
                if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
            }
        }

        // =====================================================================
        // TEST 5: WhatsAppClient Meta Cloud API Contract (Mock Fetch, 0 Live Sends)
        // =====================================================================
        {
            const prevTok = process.env.WHATSAPP_TOKEN;
            const prevPid = process.env.PHONE_NUMBER_ID;
            process.env.WHATSAPP_TOKEN = 'unit_test_meta_token';
            process.env.PHONE_NUMBER_ID = '9876543210';

            const waCalls = [];
            const mockWaFetch = async (url, opts) => {
                waCalls.push({ url, opts, body: JSON.parse(opts.body) });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        messaging_product: 'whatsapp',
                        messages: [{ id: 'wamid.unit_test_001', message_status: 'accepted' }]
                    })
                };
            };

            try {
                const wa = new WhatsAppClient({ fetch: mockWaFetch });
                assert.strictEqual(wa.getStatus().status, 'CONFIGURED');

                const sent = await wa.sendMessage({ to: '+84 90-123-4567', text: 'Reminder: standup at 9AM' });
                assert.strictEqual(sent.success, true);
                assert.strictEqual(sent.sent, true);
                assert.strictEqual(sent.to, '84901234567');
                assert.strictEqual(sent.messageId, 'wamid.unit_test_001');
                assert.strictEqual(waCalls.length, 1);
                assert.strictEqual(waCalls[0].url, 'https://graph.facebook.com/v21.0/9876543210/messages');
                assert.strictEqual(waCalls[0].body.messaging_product, 'whatsapp');
                assert.strictEqual(waCalls[0].body.text.body, 'Reminder: standup at 9AM');

                console.log('✅ [TEST 5] WhatsAppClient Meta Cloud API payload contract & E.164 normalization PASS (0 live sends)');
                passed++;
            } finally {
                if (prevTok === undefined) delete process.env.WHATSAPP_TOKEN; else process.env.WHATSAPP_TOKEN = prevTok;
                if (prevPid === undefined) delete process.env.PHONE_NUMBER_ID; else process.env.PHONE_NUMBER_ID = prevPid;
            }
        }
    } finally {
        if (serverProc) {
            try { serverProc.kill('SIGTERM'); } catch (_) {}
            await new Promise(r => setTimeout(r, 500));
            try { if (!serverProc.killed) serverProc.kill('SIGKILL'); } catch (_) {}
        }
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }

    console.log(`\n🏁 [Suite 53] KẾT QUẢ: ${passed}/${total} TESTS PASSED`);
    if (passed !== total) process.exit(1);
}

runTests().catch(err => {
    console.error('❌ [Suite 53] FATAL:', err);
    process.exit(1);
});
