/**
 * Suite 49: Phase 12 — Framework Interoperability (8 Protocols), Enterprise Multi-Tenant Governance
 * (RBAC, Salted API Keys, 4 Memory Scopes Isolation, Quotas & Billing), and Zero-Dep Node.js Client SDK + SSE.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const { AgentInteropLayer, SUPPORTED_PROTOCOLS, validateExternalIntegrationLicense } = require('../core/interop/AgentInteropLayer');
const { EnterpriseGovernance, MEMORY_SCOPES } = require('../core/enterprise/EnterpriseGovernance');
const { CyberAgentClient } = require('../sdk/cyber-agent-sdk');
const { registerAgentRoutes } = require('../routes/agent');
const { DurableTaskRuntime } = require('../core/runtime/DurableTaskRuntime');
const { AgentObservabilityPlatform } = require('../core/observability/AgentObservabilityPlatform');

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
    const tmpBase = makeTempDir('cyber-p12-');
    let server = null;

    try {
        // 1. AgentInteropLayer round-trip across ALL 8 protocols/frameworks + license compliance
        await runTest('1. AgentInteropLayer canonical round-trip across all 8 protocols + license checker', async () => {
            assert.strictEqual(SUPPORTED_PROTOCOLS.length, 8);
            const interop = new AgentInteropLayer({
                executor: async (canonicalTask) => ({
                    success: true,
                    status: 'COMPLETED',
                    result: `Handled [${canonicalTask.protocol}]: ${canonicalTask.taskInput.slice(0, 40)}`,
                    evidence: [{ type: 'tool', verified: true }],
                    evidenceVerified: true,
                    evidenceScore: 0.91
                })
            });

            const samplePayloads = {
                mcp: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'calc', arguments: { expr: '2+2' } } },
                a2a: { id: 'a2a_1', message: { parts: [{ type: 'text', text: 'Summarize quarterly report' }] } },
                openai_agents: { run_id: 'oai_1', input: 'Draft release notes', agent: { name: 'writer', tools: ['search'] } },
                langgraph: { thread_id: 'th_1', input: { messages: [{ role: 'user', content: 'Audit pipeline' }] } },
                crewai: { kickoff_id: 'cr_1', crew_name: 'research_crew', tasks: [{ description: 'Compare benchmarks' }] },
                google_adk: { invocation_id: 'adk_1', user_id: 'u1', app_name: 'cyber', new_message: { parts: [{ text: 'Check SLA' }] } },
                openhands: { id: 'oh_1', action: 'run', args: { command: 'npm test', content: 'Run tests' } },
                rest_external: { taskId: 'r_1', task: 'Verify schema' }
            };

            for (const proto of SUPPORTED_PROTOCOLS) {
                const res = await interop.handleInbound(proto, samplePayloads[proto]);
                assert.strictEqual(res.canonicalResponse.status, 'COMPLETED', `${proto} failed`);
                assert.strictEqual(res.canonicalResponse.metadata.evidenceVerified, true);
                assert.ok(res.wireResponse, `${proto} missing wireResponse`);
            }

            // License compliance check
            assert.strictEqual(validateExternalIntegrationLicense({ name: 'LangGraph', license: 'MIT', mode: 'api_adapter' }).compatible, true);
            assert.strictEqual(validateExternalIntegrationLicense({ name: 'CopyleftLib', license: 'AGPL-3.0', mode: 'bundle' }).compatible, false);
            assert.strictEqual(validateExternalIntegrationLicense({ name: 'CloudAPI', license: 'PROPRIETARY', mode: 'remote_api_only' }).compatible, true);
        });

        // 2. EnterpriseGovernance Multi-Tenant Isolation, RBAC, Salted Key Hashing & Revocation
        await runTest('2. EnterpriseGovernance RBAC, salted API key lifecycle & cross-tenant access blocking', async () => {
            const gov = new EnterpriseGovernance(tmpBase);
            gov.createTenant({ tenantId: 'tenant_a', name: 'Alpha Corp', quotas: { maxRequestsPerDay: 2, maxTokensPerDay: 10000, maxCostUsdPerDay: 5 } });
            gov.createTenant({ tenantId: 'tenant_b', name: 'Beta Corp', quotas: { maxRequestsPerDay: 5, maxTokensPerDay: 10000, maxCostUsdPerDay: 5 } });

            const devKey = gov.issueApiKey({ tenantId: 'tenant_a', userId: 'alice', role: 'developer' });
            const viewerKey = gov.issueApiKey({ tenantId: 'tenant_a', userId: 'bob', role: 'viewer' });

            // Plaintext key MUST NEVER appear on disk
            const rawKeysDisk = fs.readFileSync(gov.apiKeysPath, 'utf8');
            assert.strictEqual(rawKeysDisk.includes(devKey.apiKey), false, 'Plaintext API key must NEVER be stored on disk');

            // Authenticate valid key
            const authDev = gov.authenticateApiKey(devKey.apiKey);
            assert.strictEqual(authDev.authenticated, true);
            assert.strictEqual(authDev.principal.tenantId, 'tenant_a');

            // RBAC enforcement
            assert.strictEqual(gov.authorize(authDev.principal, 'developer:execute', { targetTenantId: 'tenant_a' }).allowed, true);
            assert.strictEqual(gov.authorize(authDev.principal, 'admin:manage_keys', { targetTenantId: 'tenant_a' }).allowed, false);

            // Cross-tenant attempt MUST be blocked
            const crossCheck = gov.authorize(authDev.principal, 'jobs:read', { targetTenantId: 'tenant_b' });
            assert.strictEqual(crossCheck.allowed, false);
            assert.ok(crossCheck.reason.includes('cross_tenant_denied'));

            // Viewer cannot submit jobs
            const authViewer = gov.authenticateApiKey(viewerKey.apiKey);
            assert.strictEqual(gov.authorize(authViewer.principal, 'jobs:submit', { targetTenantId: 'tenant_a' }).allowed, false);

            // Key revocation
            gov.revokeApiKey(devKey.keyId);
            const afterRevoke = gov.authenticateApiKey(devKey.apiKey);
            assert.strictEqual(afterRevoke.authenticated, false);
            assert.strictEqual(afterRevoke.reason, 'key_revoked');
        });

        // 3. EnterpriseGovernance 4 Strictly Separated Memory Scopes (Zero Cross-Tenant Leakage)
        await runTest('3. EnterpriseGovernance 4 Memory Scopes enforce zero cross-tenant leakage & unverified share block', async () => {
            const gov = new EnterpriseGovernance(tmpBase);
            // Personal memory
            gov.writeScopedMemory({ tenantId: 'tenant_a', userId: 'alice', scope: MEMORY_SCOPES.PERSONAL, key: 'pref', value: 'concise' });
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_a', userId: 'alice', scope: MEMORY_SCOPES.PERSONAL }).length, 1);
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_a', userId: 'bob', scope: MEMORY_SCOPES.PERSONAL }).length, 0);
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_b', userId: 'alice', scope: MEMORY_SCOPES.PERSONAL }).length, 0);

            // Organization memory
            gov.writeScopedMemory({ tenantId: 'tenant_a', userId: 'alice', scope: MEMORY_SCOPES.ORGANIZATION, key: 'policy', value: 'secret_alpha' });
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_a', userId: 'bob', scope: MEMORY_SCOPES.ORGANIZATION }).length, 1);
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_b', userId: 'eve', scope: MEMORY_SCOPES.ORGANIZATION }).length, 0);

            // Task context memory
            gov.writeScopedMemory({ tenantId: 'tenant_a', scope: MEMORY_SCOPES.TASK_CONTEXT, taskId: 't_99', key: 'scratch', value: 'alpha_ctx' });
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_a', scope: MEMORY_SCOPES.TASK_CONTEXT, taskId: 't_99' }).length, 1);
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_b', scope: MEMORY_SCOPES.TASK_CONTEXT, taskId: 't_99' }).length, 0);

            // Shared skill: unverified public_verified publish MUST throw
            let blockedUnverified = false;
            try {
                gov.writeScopedMemory({ tenantId: 'tenant_a', scope: MEMORY_SCOPES.SHARED_SKILL, key: 'bad_skill', value: 'v0', verified: false, visibility: 'public_verified' });
            } catch (_) {
                blockedUnverified = true;
            }
            assert.strictEqual(blockedUnverified, true);

            // Verified public skill IS safely shared across tenants
            gov.writeScopedMemory({ tenantId: 'tenant_a', scope: MEMORY_SCOPES.SHARED_SKILL, key: 'json_auditor', value: 'v1', verified: true, visibility: 'public_verified' });
            assert.strictEqual(gov.readScopedMemory({ tenantId: 'tenant_b', scope: MEMORY_SCOPES.SHARED_SKILL, key: 'json_auditor' }).length, 1);
        });

        // 4. EnterpriseGovernance Quota Enforcement & Billing Metering
        await runTest('4. EnterpriseGovernance daily quota enforcement & billing summary', async () => {
            const gov = new EnterpriseGovernance(tmpBase);
            assert.strictEqual(gov.checkQuota('tenant_a').allowed, true);
            gov.recordUsage('tenant_a', { tokens: 1200, estimatedCostUsd: 0.002, taskId: 't1', model: 'gemini-3.5-flash-lite' });
            gov.recordUsage('tenant_a', { tokens: 1500, estimatedCostUsd: 0.003, taskId: 't2', model: 'gemini-3.5-flash-lite' });
            const qAfter = gov.checkQuota('tenant_a');
            assert.strictEqual(qAfter.allowed, false, '3rd request must exceed maxRequestsPerDay=2');
            assert.strictEqual(qAfter.reason, 'daily_request_quota_exceeded');
            const bill = gov.getBillingSummary('tenant_a');
            assert.strictEqual(bill.totals.requests, 2);
            assert.strictEqual(bill.totals.totalTokens, 2700);
        });

        // 5. CyberAgentClient Commercial SDK end-to-end against live ephemeral Express API (Jobs, SSE Stream, Webhook, Interop, Observability)
        await runTest('5. CyberAgentClient SDK live HTTP + SSE streaming + HMAC Webhook + Interop + Observability', async () => {
            const obs = new AgentObservabilityPlatform(tmpBase);
            const interop = new AgentInteropLayer({
                executor: async (ct) => ({ success: true, status: 'COMPLETED', result: `SDK_INTEROP_OK:${ct.taskInput}`, evidenceVerified: true })
            });
            const durableRuntime = new DurableTaskRuntime(tmpBase, {
                executor: async (job, helpers) => {
                    helpers.checkpoint('RUNNING_IN_LIVE_API', { task: job.task });
                    await new Promise(r => setTimeout(r, 80));
                    obs.recordExecutionTrace({
                        taskId: job.jobId,
                        tenantId: job.tenantId,
                        userRequest: job.task,
                        result: { success: true, result: `JOB_DONE:${job.task}` },
                        model: 'test-model',
                        latencyMs: 80,
                        tokenUsage: { totalTokens: 150 },
                        verificationReport: { evidenceVerified: true, evidenceScore: 0.95 }
                    });
                    return { success: true, result: `JOB_DONE:${job.task}`, evidenceVerified: true };
                }
            });
            durableRuntime.registerWebhook({ hookId: 'sdk_hook', tenantId: 'sdk_org', secret: 'sdk_secret_123', taskTemplate: 'Webhook task {{item}}' });

            const app = express();
            app.use(express.json());
            registerAgentRoutes(app, {
                getOrchestrator: () => ({
                    globalOrchestrator: {
                        durableRuntime,
                        observability: obs,
                        interopLayer: interop,
                        skillRegistry: { listSkills: () => [{ id: 'demo-skill', status: 'ACTIVE' }] }
                    }
                }),
                PORT: 0
            });

            server = http.createServer(app);
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            const port = server.address().port;

            const client = new CyberAgentClient({ baseUrl: `http://127.0.0.1:${port}`, tenantId: 'sdk_org' });

            // Submit job & stream SSE events until COMPLETED
            const sub = await client.submitJob({ task: 'Compute quarterly KPI' });
            assert.strictEqual(sub.success, true);
            const sseEvents = [];
            await client.streamJobEvents(sub.job.jobId, (evt) => sseEvents.push(evt), { timeoutMs: 5000 });
            assert.ok(sseEvents.length >= 2, `Expected >=2 SSE events, got ${sseEvents.length}`);
            assert.ok(sseEvents.some(e => (e.status || e.state) === 'COMPLETED'));

            // Verify job state & observability traces via SDK
            const fetchedJob = await client.getJob(sub.job.jobId);
            assert.strictEqual(fetchedJob.job.status, 'COMPLETED');
            const traces = await client.listTraces();
            assert.ok(traces.count >= 1);

            // Signed webhook via SDK
            const wh = await client.triggerWebhook('sdk_hook', { item: 'invoice_42' }, 'sdk_secret_123');
            assert.strictEqual(wh.success, true);

            // Interop AgentCard & A2A call via SDK
            const card = await client.getAgentCard();
            assert.strictEqual(card.name, 'Cyber Agent Pro');
            const a2aResp = await client.invokeInterop('a2a', { id: 'a2a_live', message: { parts: [{ type: 'text', text: 'Ping' }] } });
            assert.strictEqual(a2aResp.wireResponse.status.state, 'completed');

            // Skills list via SDK
            const sk = await client.listSkills();
            assert.strictEqual(sk.count, 1);
        });

        console.log(`\n🏁 SUITE 49 SUMMARY: ${passed}/${total} TESTS PASSED`);
        if (passed !== total) process.exit(1);
    } finally {
        if (server) {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            await new Promise(r => server.close(r));
        }
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
