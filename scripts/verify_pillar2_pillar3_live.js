#!/usr/bin/env node
/**
 * scripts/verify_pillar2_pillar3_live.js
 * Focused REAL_LLM live verification (TTS_PROVIDER=google, ZERO mock) of:
 *  - Pillar 2: Autonomous LLM Skill Creation -> STATIC_AUDIT -> REAL RUNTIME_VALIDATION -> ACTIVE -> Solve Unseen Holdout
 *  - Pillar 3: Real Multi-Agent Execution (MULTI_AGENT / DYNAMIC_DAG_MULTI_AGENT) with least-privilege enforcement & evidence propagation
 */

'use strict';

process.env.TTS_PROVIDER = 'google';
process.env.MOCK_MODE = 'false';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq < 0) continue;
        const k = t.slice(0, eq).trim();
        let v = t.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (!(k in process.env)) process.env[k] = v;
    }
}
process.env.TTS_PROVIDER = 'google';
process.env.MOCK_MODE = 'false';
process.env.PORT = String(process.env.LVL7_P2P3_PORT || 3098);

require('../server');
const { shutdownHarness } = require('../services/server_context');
const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const { SKILL_STATUS } = require('../core/skills');

const PINNED = process.env.LVL7_REAL_MODEL || 'gemini-3.5-flash-lite';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hasNum = (s, target, tol = 0.1) => (String(s || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/g) || []).some(m => Math.abs(Number(m) - target) <= tol);

async function main() {
    await sleep(1500);
    const runId = `p2p3_${Date.now()}`;
    const baseDir = path.join(ROOT_DIR, 'memory', 'harness', 'live_level7_runs', runId);
    const workDir = path.join(ROOT_DIR, 'output', runId);
    fs.mkdirSync(workDir, { recursive: true });
    const p = n => path.join(workDir, n).replace(/\\/g, '/');

    fs.writeFileSync(p('val_events.ndjson'), [
        JSON.stringify({ id: 'e1', level: 'INFO', ms: 40 }),
        JSON.stringify({ id: 'e2', level: 'ERROR', ms: 510 }),
        'CORRUPT_LINE',
        JSON.stringify({ id: 'e3', level: 'ERROR', ms: 790 }),
        JSON.stringify({ id: 'e2', level: 'ERROR', ms: 510 })
    ].join('\n'));
    fs.writeFileSync(p('ho_events.ndjson'), [
        JSON.stringify({ id: 'h1', level: 'ERROR', ms: 620 }),
        '{bad_json',
        JSON.stringify({ id: 'h2', level: 'INFO', ms: 55 }),
        JSON.stringify({ id: 'h3', level: 'ERROR', ms: 880 }),
        JSON.stringify({ id: 'h1', level: 'ERROR', ms: 620 }),
        JSON.stringify({ id: 'h4', level: 'ERROR', ms: 400 })
    ].join('\n'));

    const repoDir = path.join(workDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'app.js'), [
        'const { execSync } = require("child_process");',
        'function run(x) { return execSync("ls " + x); } // command injection',
        'const HARDCODED_SECRET = "sk-live-secret-9999999999"; // hardcoded secret'
    ].join('\n'));
    fs.writeFileSync(p('metrics.json'), JSON.stringify({
        services: [
            { name: 'a', cost_usd: 120, status: 'OK' },
            { name: 'b', cost_usd: 180, status: 'OK' }
        ]
    }));

    const orch = new AgentOrchestrator({
        baseDir,
        serverUrl: `http://127.0.0.1:${process.env.PORT}`,
        skillsRootDir: path.join(ROOT_DIR, 'skills'),
        skillRegistryDir: path.join(baseDir, 'reg'),
        disableAutoHarnessOptimize: true
    });
    const realExec = orch.skillEngine.createOrchestratorSkillRuntimeExecutor(orch, {
        model: PINNED,
        strictPinnedModel: true,
        allowMockFallback: false,
        maxToolIterations: 6
    });

    try {
        const p3Only = process.argv.includes('--p3-only');
        let p2 = null;
        let holdoutRes = null;
        let hoPassed = false;
        if (!p3Only) {
        console.log('🛠️ [Pillar 2] Running Autonomous LLM Skill Creation -> STATIC_AUDIT -> REAL RUNTIME_VALIDATION -> ACTIVE...');
        const p2 = await orch.skillCreator.discoverCreateAndValidateSkill({
            episodes: [
                { goal: 'Parse NDJSON event logs skipping malformed JSON lines and deduplicating by ID', domain: 'ndjson_logs', structuralSchema: 'NDJSON_LOG_ANOMALY', verified: false, failureRootCauses: ['json_decode_crash_and_duplicate_ids'], toolsUsed: ['READ_FILE', 'RUN_CODE'] },
                { goal: 'Compute error latency metrics from corrupted NDJSON telemetry stream', domain: 'ndjson_logs', structuralSchema: 'NDJSON_LOG_ANOMALY', verified: false, failureRootCauses: ['json_decode_crash_and_duplicate_ids'], toolsUsed: ['READ_FILE', 'RUN_CODE'] }
            ],
            orchestrator: orch,
            model: PINNED,
            internalExperiences: [{ verified: true, domain: 'data_analysis', lesson: 'Parse line-by-line catching JSONDecodeError and deduplicate IDs via Python RUN_CODE.' }],
            externalResearch: [{ url: 'https://docs.python.org/3/library/json.html', title: 'Python json docs', summary: 'Use json.loads line-by-line catching json.JSONDecodeError for resilient NDJSON parsing.' }],
            runtimeExecutor: async (task, payload, i) => {
                await sleep(2500);
                const r = await realExec({
                    ...task,
                    prompt: `Parse NDJSON file "${p('val_events.ndjson')}" via Python RUN_CODE skipping malformed lines and deduplicating by id: report unique ERROR count and mean ms across unique ERROR events.`,
                    expectedTools: ['RUN_CODE'],
                    requiredProcedureKeywords: ['2', '650']
                }, payload, i);
                r.passed = Boolean(r.passed && hasNum(r.output, 2, 0.01) && hasNum(r.output, 650, 1));
                r.evidenceVerified = Boolean(r.passed && (r.evidenceVerified || r.evidenceScore >= 0.70));
                return r;
            },
            activateOnPass: true
        });

        await sleep(2500);
        console.log('🎯 [Pillar 2B] Solving UNSEEN Holdout NDJSON Task with Newly Created Skill...');
        const holdoutRes = await orch.execute(
            `Parse NDJSON log file "${p('ho_events.ndjson')}" via Python RUN_CODE skipping malformed JSON lines and deduplicating by id: report unique ERROR count and exact sum of ms for unique ERROR events.`,
            {
                taskId: 'p2_ho_ndjson',
                domain: 'ndjson_logs',
                model: PINNED,
                strictPinnedModel: true,
                allowMockFallback: false,
                executionMode: 'adaptive',
                benchmark: true,
                benchmarkCleanMode: true,
                excludeSeededMemory: true,
                disableEvolution: true
            }
        );
        hoPassed = hasNum(holdoutRes.result, 3, 0.01) && hasNum(holdoutRes.result, 1900, 1);
        }

        console.log('🤖 [Pillar 3] Runtime-Validating Specialist Skills & Running Real Multi-Agent Execution...');
        for (const sid of ['github-repo-audit', 'data-analysis']) {
            await sleep(2500);
            const pr = sid === 'github-repo-audit'
                ? `Audit repo "${repoDir.replace(/\\/g, '/')}" by calling LIST_FILES first and then calling READ_FILE on app.js directly (do not use RUN_CODE): name the 2 security flaws in app.js.`
                : `Analyze "${p('metrics.json')}" via Python RUN_CODE: compute sum of cost_usd across all services.`;
            const baseSuite = orch.skillEvaluator.loadEvalSuite(sid);
            const rt = await orch.skillEvaluator.runRuntimeValidation(sid, {
                evalSuite: {
                    ...baseSuite,
                    tasks: [{ id: `${sid}_rt`, prompt: pr, expectedTools: sid === 'github-repo-audit' ? ['LIST_FILES', 'READ_FILE'] : ['RUN_CODE'], requiredProcedureKeywords: [] }]
                },
                executor: async (t, pl, i) => {
                    const r = await realExec(t, pl, i);
                    r.evidenceVerified = Boolean(r.passed && (r.evidenceVerified || r.evidenceScore >= 0.7));
                    return r;
                },
                autoTransition: true,
                autoApprove: true
            });
            if (rt.passed) orch.skillRegistry.transitionStatus(sid, SKILL_STATUS.ACTIVE, { evalReport: rt });
        }

        await sleep(2500);
        const maRes = await orch.execute(
            `Coordinate parallel specialist agents (code audit agent and data analysis agent) to: (1) conduct a GitHub repository security audit on "${repoDir.replace(/\\/g, '/')}" for its 2 security vulnerabilities in app.js, and (2) run data analysis on "${p('metrics.json')}" via Python RUN_CODE to compute exact total cost_usd.`,
            {
                taskId: 'p3_live_ma',
                forceMultiAgent: true,
                maxSkills: 2,
                model: PINNED,
                strictPinnedModel: true,
                allowMockFallback: false,
                executionMode: 'adaptive',
                benchmark: true,
                benchmarkCleanMode: true,
                excludeSeededMemory: true,
                disableEvolution: true
            }
        );

        const outPath = path.join(ROOT_DIR, 'benchmarks', 'gaia', 'results', 'level7_pillar2_pillar3_live_verification.json');
        const prev = (p3Only && fs.existsSync(outPath)) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : {};
        const summary = {
            timestamp: new Date().toISOString(),
            benchmarkMode: 'REAL_LLM',
            provider: 'google_gemini',
            pinnedModel: PINNED,
            ttsProviderUsed: process.env.TTS_PROVIDER,
            pillar2_closedLoopLlmSkillCreation: p3Only ? prev.pillar2_closedLoopLlmSkillCreation : {
                created: p2.created,
                skillId: p2.skillId,
                status: p2.status,
                activated: p2.activated,
                staticAuditPassed: Boolean(p2.staticAudit?.passed),
                staticGateFailures: p2.staticAudit?.gateFailures || [],
                runtimeValidationPassed: Boolean(p2.runtimeValidation?.passed),
                runtimeMetrics: p2.runtimeValidation?.metrics || null,
                sandboxDir: p2.drafted?.sandboxDir || null,
                knowledgeProvenance: p2.drafted?.knowledgeProvenance || null,
                holdoutTaskUsingNewSkill: {
                    passed: hoPassed,
                    selectedSkills: holdoutRes.skillExecution?.selectedSkills?.map(s => s.id) || [],
                    executionMode: holdoutRes.skillExecution?.executionMode || null,
                    evidenceVerified: Boolean(holdoutRes.verificationReport?.evidenceVerified),
                    evidenceScore: holdoutRes.verificationReport?.evidenceScore ?? null,
                    tokens: holdoutRes.stats?.taskUsage?.totalTokens || 0
                }
            },
            pillar3_liveMultiAgentExecution: {
                passed: (/injection|execSync/i.test(maRes.result) || /secret|key/i.test(maRes.result)) && hasNum(maRes.result, 300, 0.5),
                executionTopology: maRes.multiAgentExecution?.executionTopology || null,
                multiAgentExecuted: Boolean(maRes.multiAgentExecution?.multiAgentExecuted),
                agentCount: maRes.multiAgentExecution?.agentCount || 0,
                succeededAgents: maRes.multiAgentExecution?.succeededAgents || 0,
                leastPrivilegeEnforced: Boolean(maRes.multiAgentExecution?.leastPrivilegeEnforced),
                blockedUnauthorizedAttempts: maRes.multiAgentExecution?.blockedUnauthorizedAttempts || [],
                handoffContractsCount: maRes.multiAgentExecution?.handoffContracts?.length || 0,
                evidenceVerified: Boolean(maRes.verificationReport?.evidenceVerified),
                evidenceScore: maRes.verificationReport?.evidenceScore ?? null,
                conflictResolution: maRes.multiAgentExecution?.conflictResolution || null
            }
        };

        fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
        console.log('=== PILLAR 2 & 3 LIVE SUMMARY ===\n' + JSON.stringify(summary, null, 2));
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(path.join(ROOT_DIR, 'skills', '_drafts'), { recursive: true, force: true }); } catch (_) {}
        await shutdownHarness({ timeoutMs: 2000 });
    }
    process.exit(0);
}

main().catch(async e => {
    console.error('❌ Pillar 2 & 3 live verification failed:', e);
    try { await shutdownHarness({ timeoutMs: 2000 }); } catch (_) {}
    process.exit(1);
});
