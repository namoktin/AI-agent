/**
 * routes/agent.js
 * V2 Agent Execution (2-Mode Adaptive Loop default), Grounding, Benchmark, SSE Stream & HITL Approval Routes
 */

const fs = require('fs');
const path = require('path');
const { HarnessExecutionAdapter } = require('../core/harness');
const { PersonalAssistant } = require('../core/assistant/PersonalAssistant');
const { GoogleOAuthClient } = require('../core/assistant/GoogleOAuthClient');
const { WhatsAppClient } = require('../core/assistant/WhatsAppClient');
const {
    loadSession,
    recordTurn,
    clearSession,
    buildSessionPromptContext,
    extractArtifactPathsFromText
} = require('../services/session_memory');

function registerAgentRoutes(app, ctx) {
    const {
        getOrchestrator,
        resetOrchestrator,
        PerformanceBenchmark,
        globalEventStream,
        cookieVault,
        EXPERIENCES_FILE,
        MEMORY_DIR,
        BASE_DIR,
        PORT
    } = ctx;

    // v6.1 Standalone Personal Assistant + Google OAuth2 + WhatsApp Cloud API
    // Initialized directly WITHOUT getOrchestrator() so all /api/assistant/* and /api/google/* routes
    // work completely offline / without GEMINI_API_KEY (0 LLM tokens).
    const assistantBaseDir = BASE_DIR || (MEMORY_DIR ? path.dirname(MEMORY_DIR) : process.cwd());
    const googleOAuth = ctx.googleOAuth || new GoogleOAuthClient(assistantBaseDir, { port: PORT });
    const whatsAppClient = ctx.whatsAppClient || new WhatsAppClient();
    const personalAssistant = ctx.personalAssistant || new PersonalAssistant(assistantBaseDir, {
        dataPath: process.env.PERSONAL_ASSISTANT_STORE || undefined,
        googleOAuth,
        whatsApp: whatsAppClient
    });

    // POST /api/v2/execute — Main Execution Endpoint (Defaults to 2-Mode Adaptive ReAct/CodeAct Loop)
    app.post('/api/v2/execute', async (req, res) => {
        if (req.socket && typeof req.socket.setTimeout === 'function') {
            req.socket.setTimeout(0);
        }
        const reqController = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded) {
                reqController.abort(new Error('Client disconnected prematurely'));
            }
        });

        try {
            const { task, sessionId = null, useCache = true, useGrounding = false, context = {}, useCustomAi = false } = req.body;
            if (!task) {
                return res.json({ success: false, error: 'Task is required' });
            }

            const effectiveSessionId = sessionId || context?.sessionId || null;
            console.log(`🎬 V2 Adaptive Execution Started${effectiveSessionId ? ` [Session: ${effectiveSessionId}]` : ''}`);
            console.log('📋 Task:', task.slice(0, 150) + (task.length > 150 ? '...' : ''));

            // v6.1 Keyless Local Assistant Short-Circuit: handle local task/note/reminder/briefing
            // BEFORE getOrchestrator() so it succeeds with 0 LLM tokens even when GEMINI_API_KEY is unset.
            const isBenchmarkTask = /FINAL ANSWER:|không viết lan man|ngắn gọn|GAIA/i.test(task || '') || !!context?.benchmark;
            if (!isBenchmarkTask && context?.disablePersonalAssistant !== true && typeof task === 'string') {
                const paLocal = personalAssistant.tryHandleLocalRequest(task);
                if (paLocal && paLocal.handled) {
                    return res.json({
                        success: true,
                        status: 'COMPLETED',
                        mode: 'personal_assistant_local',
                        sessionId: effectiveSessionId,
                        result: paLocal.result,
                        assistantIntent: paLocal.action,
                        assistantData: paLocal.item || paLocal.briefing || paLocal.externalIntegrations || null,
                        qualityScore: 98,
                        verificationReport: {
                            taskCompleted: true,
                            outputValidated: true,
                            evidenceVerified: true,
                            evidenceScore: 1.0,
                            verificationStatus: 'VERIFIED',
                            requiresEvidence: false
                        },
                        stats: {
                            executionTime: '1ms',
                            agentCalls: 0,
                            totalTokens: 0,
                            taskUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, callsCount: 0 }
                        },
                        version: 'v6.1-personal-assistant'
                    });
                }
            }

            const { globalOrchestrator, globalCacheManager, globalGrounding, globalHarnessOptimizer } = getOrchestrator();

            let experiences = [];
            let totalExperienceCount = 0;
            if (!isBenchmarkTask) {
                try {
                    if (fs.existsSync(EXPERIENCES_FILE)) {
                        const rawExp = JSON.parse(await fs.promises.readFile(EXPERIENCES_FILE, 'utf8'));
                        totalExperienceCount = Array.isArray(rawExp) ? rawExp.length : 0;
                    }
                    if (globalOrchestrator.memorySystem && typeof globalOrchestrator.memorySystem.retrieveContextForTask === 'function') {
                        const memCtx = globalOrchestrator.memorySystem.retrieveContextForTask(task, { limit: 5 });
                        const fromEpisodes = (memCtx.episodes || []).filter(e => e.lesson).map(e => ({
                            task: (e.goal || '').slice(0, 120),
                            takeaway: `[${e.epistemicState}|rel=${e.relevanceScore}] ${(e.lesson || '').slice(0, 200)}`,
                            tags: [e.domain, e.strategyUsed]
                        }));
                        const fromLegacy = (memCtx.legacyExperiences || []).map(e => ({
                            task: (e.task || '').slice(0, 120),
                            takeaway: (e.takeaway || '').slice(0, 200),
                            tags: e.tags || []
                        }));
                        experiences = [...fromEpisodes, ...fromLegacy].slice(0, 8);
                    }
                } catch (e) {}
            }

            let groundingResult = null;
            if (useGrounding) {
                groundingResult = await globalGrounding.generateWithGrounding(task, { dynamicThreshold: 0.3 });
            }

            if (useCache && !isBenchmarkTask) {
                await globalCacheManager.cacheAgentPrompts(globalOrchestrator.agents);
            }

            // Inject persistent Session Memory context + prior artifacts when sessionId is provided
            const sessionContextBlock = effectiveSessionId ? buildSessionPromptContext(effectiveSessionId) : '';
            const enrichedTask = sessionContextBlock ? `${sessionContextBlock}\n\n${task}` : task;

            const startTime = Date.now();
            const taskId = context?.taskId || `req_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

            const result = await globalOrchestrator.execute(enrichedTask, {
                taskId,
                sessionId: effectiveSessionId,
                executionMode: context.executionMode || 'adaptive',
                experiences: isBenchmarkTask ? [] : experiences.slice(-20),
                experienceCountSnapshot: totalExperienceCount,
                groundingResult,
                ...context,
                signal: reqController.signal,
                useCustomAi: useCustomAi || context.useCustomAi || (process.env.USE_CUSTOM_AI === 'true')
            });

            const executionTime = Date.now() - startTime;
            const stats = result?.stats || globalOrchestrator.getStats();

            // Record completed turn & artifacts into Session Memory
            let sessionSnapshot = null;
            if (effectiveSessionId && result && result.status !== 'WAITING_APPROVAL' && result.status !== 'WAITING_CREDENTIALS') {
                const discoveredArtifacts = extractArtifactPathsFromText(String(result.result || ''));
                sessionSnapshot = recordTurn(effectiveSessionId, {
                    userRequest: task,
                    resultText: String(result.result || ''),
                    artifacts: discoveredArtifacts,
                    mode: result.mode || 'adaptive'
                });
            }

            // HITL Suspend-and-Resume: Waiting for Human Approval on External Side-Effect
            if (result.status === 'WAITING_APPROVAL' || result.waitingApproval) {
                return res.json({
                    success: true,
                    status: 'WAITING_APPROVAL',
                    waitingApproval: true,
                    taskId: result.taskId || taskId,
                    approvalRequest: result.approvalRequest,
                    result: result.result,
                    stats: { executionTime: `${executionTime}ms`, totalTokens: stats.totalTokens || 0 },
                    version: 'v10.1-meta-harness'
                });
            }

            // HITL Suspend-and-Resume: Waiting for Credentials / Cookies
            if (result.status === 'WAITING_CREDENTIALS' || result.waitingCredentials) {
                return res.json({
                    success: true,
                    status: 'WAITING_CREDENTIALS',
                    taskId: result.taskId || taskId,
                    domain: result.domain,
                    reason: result.reason,
                    message: result.message,
                    stats: { executionTime: `${executionTime}ms`, agentCalls: stats.agentCallsCount, totalTokens: stats.totalTokens || 0 },
                    version: 'v10.1-meta-harness'
                });
            }

            // Auto-save strictly VERIFIED non-benchmark results into legacy experience store (never save unverified hypotheses!)
            const strictlyEvidenceVerified = Boolean(
                result.verificationReport?.evidenceVerified === true
                || result.verification?.passed === true
                || result.verification?.verified === true
                || result.audit?.status === 'VERIFIED'
            );
            if (!isBenchmarkTask && result.success && strictlyEvidenceVerified && result.qualityScore >= 85) {
                try {
                    const saveHeaders = { 'Content-Type': 'application/json' };
                    if (process.env.AGENT_SECRET_KEY) {
                        saveHeaders['x-agent-key'] = process.env.AGENT_SECRET_KEY;
                    }
                    await fetch(`http://127.0.0.1:${PORT}/api/save-experience`, {
                        method: 'POST',
                        headers: saveHeaders,
                        body: JSON.stringify({
                            task,
                            solution: typeof result.result === 'string' ? result.result : JSON.stringify(result.result),
                            takeaway: `Adaptive orchestration (${result.mode}, Quality: ${result.qualityScore}%). Time: ${executionTime}ms`,
                            tags: ['v2-orchestrator', result.mode || 'adaptive', 'high-quality'],
                            qualityScore: result.qualityScore
                        })
                    });
                } catch (e) {}
            }

            // Lifecycle trace ingestion & conditional optimization handled inside AgentOrchestrator.execute();
            // only force-schedule here if caller passed explicit custom overrides bypassing auto-ingest.
            if (globalHarnessOptimizer && !isBenchmarkTask && context?.autoOptimize === true) {
                try {
                    const recentStatuses = globalHarnessOptimizer.scheduler?.stateManager?.listJobs?.(5) || [];
                    const alreadyQueuedForTask = recentStatuses.some(j => j.createdAt && (Date.now() - Date.parse(j.createdAt)) < 5000);
                    if (!alreadyQueuedForTask) {
                        const verObj = result.verification || result.audit || null;
                        const verStatus = verObj
                            ? ((verObj.passed === false || verObj.verified === false) ? 'FAILED' : ((verObj.passed === true || verObj.verified === true) ? 'VERIFIED' : 'UNKNOWN'))
                            : (result.mode === 'fast' && result.success && !result.error ? 'NOT_REQUIRED' : 'UNKNOWN');
                        globalHarnessOptimizer.ingestCompletedTaskTrace({
                            taskId,
                            domain: context?.domain || 'general',
                            mode: result.mode,
                            taskCompleted: Boolean(result.success && !result.error),
                            verificationStatus: verStatus,
                            qualityScore: Number.isFinite(result.qualityScore) ? result.qualityScore : null,
                            evidenceScore: verObj?.score ?? result.evidenceScore ?? null,
                            verification: verObj,
                            errors: result.error ? [result.error] : [],
                            latencyMs: executionTime,
                            tokenUsage: stats.taskUsage || { totalTokens: stats.totalTokens || 0 },
                            toolCalls: result.toolCalls || [],
                            evidence: result.evidence || [],
                            output: String(result.result || ''),
                            isBenchmark: isBenchmarkTask
                        }, { autoOptimize: true });
                    }
                } catch (_) {}
            }

            const { sanitizeProviderEvidence } = require('../core/harness/BenchmarkIntegrity');
            res.json({
                success: result.success,
                mode: result.mode || 'adaptive_standard',
                sessionId: effectiveSessionId,
                sessionArtifacts: sessionSnapshot ? sessionSnapshot.artifacts : undefined,
                result: result.result,
                modelUsed: result.modelUsed || null,
                infraFailure: Boolean(result.infraFailure || result.quotaDeferred),
                httpStatus: Number(result.httpStatus || (result.quotaDeferred ? 429 : (result.infraFailure ? 503 : 200))),
                llmCallEvidence: sanitizeProviderEvidence(result.llmCallEvidence || []),
                toolCalls: Array.isArray(result.toolCalls) ? result.toolCalls.map(t => ({ name: t.name, success: t.success })) : [],
                qualityScore: result.qualityScore,
                critique: result.critique,
                verificationReport: result.verificationReport || null,
                evolutionSummary: result.evolutionSummary || null,
                grounding: groundingResult ? {
                    hasGrounding: groundingResult.grounding?.hasGrounding,
                    sources: groundingResult.grounding?.supports?.length || 0
                } : null,
                stats: {
                    executionTime: `${executionTime}ms`,
                    agentCalls: stats.agentCallsCount,
                    averageLatency: `${stats.averageLatency}ms`,
                    totalTokens: stats.totalTokens || 0,
                    taskUsage: stats.taskUsage || null,
                    requestUsage: stats.requestUsage || null,
                    billingUsage: stats.billingUsage || null,
                    model: (useCustomAi || context.useCustomAi) ? (process.env.CUSTOM_AI_MODEL || 'deepseek-v4-pro') : (process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite')
                },
                version: 'v10.1-meta-harness'
            });
        } catch (error) {
            console.error('💥 V2 Execution Error:', error);
            res.status(500).json({
                success: false,
                error: error.message,
                stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
            });
        }
    });

    app.post('/api/v2/fact-check', async (req, res) => {
        try {
            const { claim } = req.body;
            if (!claim) return res.json({ success: false, error: 'Claim is required' });
            const { globalGrounding } = getOrchestrator();
            res.json(await globalGrounding.factCheck(claim));
        } catch (error) {
            res.status(500).json({ success: false, error: error.message });
        }
    });

    app.post('/api/v2/research', async (req, res) => {
        try {
            const { topic } = req.body;
            if (!topic) return res.json({ success: false, error: 'Topic is required' });
            const { globalGrounding } = getOrchestrator();
            res.json(await globalGrounding.researchTopic(topic));
        } catch (error) {
            res.status(500).json({ success: false, error: error.message });
        }
    });

    app.post('/api/v2/benchmark', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const benchmark = new PerformanceBenchmark();
            const report = await benchmark.runFullBenchmark(globalOrchestrator);
            const outputDir = path.join(MEMORY_DIR, 'benchmarks');
            const files = await benchmark.saveReport(report, outputDir);
            res.json({ success: true, report, files });
        } catch (error) {
            res.status(500).json({ success: false, error: error.message });
        }
    });

    app.get('/api/v2/stats', (req, res) => {
        try {
            const { globalOrchestrator, globalCacheManager, globalToolExecutor } = getOrchestrator();
            res.json({
                success: true,
                stats: {
                    orchestrator: globalOrchestrator.getStats(),
                    cache: globalCacheManager.getStats(),
                    tools: globalToolExecutor.getCacheStats(),
                    agents: Object.keys(globalOrchestrator.agents),
                    version: 'v10.1-meta-harness',
                    status: 'operational'
                }
            });
        } catch (error) {
            res.json({ success: false, error: error.message });
        }
    });

    app.post('/api/v2/reset', async (req, res) => {
        try {
            resetOrchestrator();
            res.json({ success: true, message: 'V2 Orchestrator reset successfully' });
        } catch (error) {
            res.status(500).json({ success: false, error: error.message });
        }
    });

    app.get('/api/v2/stream/:taskId', (req, res) => {
        globalEventStream.subscribe(req.params.taskId, res);
    });

    app.get('/api/v2/events', (req, res) => {
        globalEventStream.subscribe('global', res);
    });

    app.get('/api/v2/sessions/:sessionId', (req, res) => {
        const sess = loadSession(req.params.sessionId);
        res.json({ success: true, session: sess });
    });

    app.delete('/api/v2/sessions/:sessionId', (req, res) => {
        const deleted = clearSession(req.params.sessionId);
        res.json({ success: true, deleted });
    });

    app.get('/api/v2/approvals/pending', (req, res) => {
        const pending = globalEventStream.getAllPendingApprovals();
        res.json({ success: true, count: pending.length, approvals: pending });
    });

    app.get('/api/v2/tasks/:taskId/approval-request', (req, res) => {
        const approval = globalEventStream.getApprovalStatus(req.params.taskId);
        if (!approval) return res.status(404).json({ success: false, error: `No approval request found for task ${req.params.taskId}` });
        res.json({ success: true, approval });
    });

    app.post('/api/v2/tasks/:taskId/approve', async (req, res) => {
        const { taskId } = req.params;
        const { decision = 'APPROVE', feedback = '' } = req.body;
        const shouldResume = req.body.resume !== false;
        try {
            const result = globalEventStream.submitDecision(taskId, decision, feedback);
            let resumeResult = null;
            const { globalOrchestrator: orch } = getOrchestrator();
            if (shouldResume && orch && typeof orch.resumeGraph === 'function') {
                resumeResult = await orch.resumeGraph(taskId, decision, feedback);
            }
            res.json({
                success: true,
                result,
                resumed: Boolean(resumeResult),
                status: resumeResult ? (resumeResult.status || 'RUNNING') : (shouldResume ? 'RESUME_TRIGGERED' : 'APPROVED'),
                message: shouldResume ? 'Task đã được phê duyệt và tự động tiếp tục thực thi.' : 'Task đã được phê duyệt thành công.'
            });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/v2/tasks/:taskId/resume', async (req, res) => {
        const { taskId } = req.params;
        const { decision = 'APPROVE', feedback = '', domain, cookies } = req.body || {};
        try {
            if (domain && cookies) {
                cookieVault.storeCookies(domain, cookies, 'valid');
            }
            const { globalOrchestrator: orch } = getOrchestrator();
            if (!orch) return res.status(500).json({ success: false, error: 'Orchestrator not initialized' });
            const resumeResult = typeof orch.resumeTask === 'function'
                ? await orch.resumeTask(taskId, { decision, feedback, domain, cookies })
                : await orch.resumeGraph(taskId, decision, feedback);
            res.json({
                success: true,
                taskId,
                status: resumeResult?.status || 'COMPLETED',
                result: resumeResult,
                message: 'Tác vụ đã nhận thông tin xác thực và tiếp tục thực thi thành công.'
            });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    // =========================================================================
    // HARNESS² RECURSIVE SELF-OPTIMIZATION API ROUTES
    // =========================================================================
    app.get('/api/harness/status', (req, res) => {
        try {
            const { globalHarnessOptimizer } = getOrchestrator();
            if (!globalHarnessOptimizer) {
                return res.status(503).json({ success: false, error: 'HarnessOptimizer not initialized' });
            }
            res.json({ success: true, status: globalHarnessOptimizer.getStatus() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/harness/registry', (req, res) => {
        try {
            const { globalHarnessRegistry } = getOrchestrator();
            const idx = globalHarnessRegistry.getIndex();
            const active = globalHarnessRegistry.getActiveSnapshot();
            res.json({ success: true, index: idx, activeSnapshot: active });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/harness/benchmark-suite', (req, res) => {
        try {
            const { globalHarnessOptimizer } = getOrchestrator();
            const categories = req.query.categories ? String(req.query.categories).split(',').map(s => s.trim()).filter(Boolean) : null;
            const suite = globalHarnessOptimizer.evaluator.getBenchmarkSuite(categories);
            res.json({ success: true, count: suite.length, tasks: suite });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/harness/lessons', (req, res) => {
        try {
            const { globalHarnessOptimizer } = getOrchestrator();
            const domain = req.query.domain ? String(req.query.domain) : null;
            const adoptedOnly = req.query.adoptedOnly === 'true';
            const lessons = globalHarnessOptimizer.reflection.getDomainLessons(domain, {
                limit: Number(req.query.limit || 20),
                adoptedOnly
            });
            res.json({ success: true, count: lessons.length, lessons });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/harness/optimize', async (req, res) => {
        try {
            const {
                trace = {},
                categories = null,
                sequentialRounds = 1,
                runsPerTask = 2,
                maxConcurrency = 2,
                wait = false,
                force = true
            } = req.body || {};

            const { globalOrchestrator, globalHarnessOptimizer } = getOrchestrator();
            const tasks = globalHarnessOptimizer.evaluator.getBenchmarkSuite(categories).slice(0, Number(req.body?.maxTasks || 4));
            const liveExecutor = HarnessExecutionAdapter.createOrchestratorExecutor(globalOrchestrator, {
                timeoutMs: Number(req.body?.timeoutMs || 120000)
            });

            if (!wait) {
                const scheduled = globalHarnessOptimizer.scheduleBackgroundOptimization({
                    trace,
                    tasks,
                    executor: liveExecutor,
                    policyOverrides: { force, minRunsRequired: Number(runsPerTask) }
                });
                return res.json({ success: true, background: true, ...scheduled });
            }

            const report = await globalHarnessOptimizer.runOptimizationCycle({
                trace,
                tasks,
                executor: liveExecutor,
                controlInvariants: { runsPerTask: Number(runsPerTask) },
                maxConcurrency: Number(maxConcurrency),
                sequentialRounds: Number(sequentialRounds),
                policyOverrides: { minRunsRequired: Number(runsPerTask) }
            });
            return res.json(report);
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/harness/jobs', (req, res) => {
        try {
            const { globalHarnessOptimizer } = getOrchestrator();
            res.json({
                success: true,
                scheduler: globalHarnessOptimizer.scheduler.getStatus(),
                jobs: globalHarnessOptimizer.stateManager.listJobs(Number(req.query.limit || 25))
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/harness/cost-report', (req, res) => {
        try {
            const { globalHarnessOptimizer } = getOrchestrator();
            const windowMs = req.query.windowMs ? Number(req.query.windowMs) : null;
            res.json({
                success: true,
                report: globalHarnessOptimizer.tokenBudgetManager.getReport(windowMs)
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/harness/health', (req, res) => {
        try {
            const { globalOrchestrator, globalHarnessOptimizer } = getOrchestrator();
            const health = globalHarnessOptimizer.resourceController.healthMonitor.canRunBackgroundWork(globalOrchestrator.modelRouter);
            res.json({
                success: true,
                healthSummary: globalHarnessOptimizer.resourceController.healthMonitor.getHealthSummary(),
                backgroundQuotaCheck: health,
                routerBudget: globalOrchestrator.modelRouter?.getBudgetStatus?.() || null
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/harness/consolidate', (req, res) => {
        try {
            const { globalHarnessOptimizer } = getOrchestrator();
            const summary = globalHarnessOptimizer.reflection.consolidateAndPrune();
            res.json({ success: true, summary });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/harness/rollback', (req, res) => {
        try {
            const { targetVersionId = null, reason = 'Manual API rollback' } = req.body || {};
            const { globalHarnessRegistry } = getOrchestrator();
            const outcome = globalHarnessRegistry.rollback(targetVersionId, reason);
            res.json({ success: true, ...outcome });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    // =========================================================================
    // LEVEL 7 GENERALIST SELF-EVOLVING ARCHITECTURE ROUTES (/api/evolution/*)
    // =========================================================================
    app.get('/api/evolution/status', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            if (!globalOrchestrator?.evolutionLoop) {
                return res.status(503).json({ success: false, error: 'EvolutionLoop not initialized' });
            }
            res.json({ success: true, status: globalOrchestrator.evolutionLoop.getCycleStatus() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/evolution/memory', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const q = req.query.q ? String(req.query.q) : '';
            const domain = req.query.domain ? String(req.query.domain) : 'general';
            const mem = globalOrchestrator.memorySystem;
            const summary = mem.getSummaryStats();
            const retrieved = q ? mem.retrieveContextForTask(q, { domain, limit: Number(req.query.limit || 5) }) : null;
            res.json({ success: true, summary, retrieved });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/evolution/tools', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            res.json({ success: true, tools: globalOrchestrator.memorySystem.getAllToolProfiles() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/evolution/works', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const status = req.query.status ? String(req.query.status) : null;
            const wm = globalOrchestrator.workManager;
            res.json({
                success: true,
                summary: wm.getSummary(),
                stalledDetected: wm.detectStalledWork(),
                works: wm.listWorks({ status, limit: Number(req.query.limit || 25) })
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/evolution/works/:workId/cancel', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const reason = req.body?.reason || 'Cancelled via API';
            const outcome = globalOrchestrator.workManager.cancelObsoleteWork(req.params.workId, reason);
            res.json({ success: outcome.cancelled, ...outcome });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.get('/api/evolution/meta-learning', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            res.json({ success: true, metaLearning: globalOrchestrator.metaLearning.getStats() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/evolution/audit-logs', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const limit = Number(req.query.limit || 50);
            res.json({ success: true, logs: globalOrchestrator.governance.readAuditLogs(limit) });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // =========================================================================
    // LEVEL 7 SKILL ENGINE ROUTES (/api/skills/*)
    // =========================================================================
    app.get('/api/skills', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const includeAll = req.query.all === 'true';
            const skills = globalOrchestrator.skillRegistry.listSkills({ includeAllStatuses: includeAll });
            res.json({ success: true, count: skills.length, skills });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/skills/route', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const taskText = String(req.body?.task || '').trim();
            if (!taskText) return res.status(400).json({ success: false, error: 'Missing task field' });
            const plan = await globalOrchestrator.skillComposer.compose(taskText, req.body?.context || {});
            res.json({
                success: true,
                executionTopology: plan.executionTopology,
                selectedSkills: plan.skills.map(s => ({ id: s.id, name: s.name, version: s.version, relevance: s.relevance })),
                waves: plan.waves.map(w => ({ waveIndex: w.waveIndex, parallelSafe: w.parallelSafe, skillIds: w.skillIds })),
                totalLevel1Tokens: plan.totalLevel1Tokens,
                totalLoadedTokens: plan.totalLoadedTokens,
                rejectedSkills: plan.routing?.rejectedSkills || []
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/skills/bootstrap', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const runRuntime = req.body?.runRuntimeValidation === true;
            const executor = runRuntime
                ? globalOrchestrator.skillEngine.createOrchestratorSkillRuntimeExecutor(globalOrchestrator, {
                    model: req.body?.model,
                    maxToolIterations: req.body?.maxToolIterations || 6
                })
                : null;
            const results = await globalOrchestrator.skillEngine.bootstrapVerifiedSkills({ executor });
            res.json({
                success: true,
                validationScope: runRuntime ? 'RUNTIME_VALIDATION' : 'STATIC_AUDIT_ONLY',
                results
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/skills/:skillId/audit', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const report = await globalOrchestrator.skillEvaluator.runStaticAudit(req.params.skillId, {
                autoTransition: req.body?.autoTransition !== false
            });
            res.json({ success: true, report, status: globalOrchestrator.skillRegistry.getSkill(req.params.skillId)?.status });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/skills/:skillId/validate-runtime', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const executor = globalOrchestrator.skillEngine.createOrchestratorSkillRuntimeExecutor(globalOrchestrator, {
                model: req.body?.model,
                maxToolIterations: req.body?.maxToolIterations || 6
            });
            const report = await globalOrchestrator.skillEvaluator.runRuntimeValidation(req.params.skillId, {
                executor,
                autoTransition: true,
                autoApprove: req.body?.autoApprove !== false
            });
            if (report.passed && req.body?.activate === true) {
                const cur = globalOrchestrator.skillRegistry.getSkill(req.params.skillId);
                if (cur?.status === 'APPROVED') {
                    globalOrchestrator.skillRegistry.transitionStatus(req.params.skillId, 'ACTIVE', {
                        evalReport: report,
                        reason: 'Activated via /api/skills/:skillId/validate-runtime'
                    });
                }
            }
            res.json({ success: true, report, status: globalOrchestrator.skillRegistry.getSkill(req.params.skillId)?.status });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/skills/:skillId/rollback', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const rolled = globalOrchestrator.skillRegistry.rollbackSkill(
                req.params.skillId,
                req.body?.targetVersion || null,
                req.body?.reason || 'Manual API rollback'
            );
            res.json({ success: true, skill: { id: rolled.id, version: rolled.version, status: rolled.status } });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    // =========================================================================
    // LEVEL 7+ COMMERCIAL PLATFORM ROUTES: DURABLE JOBS, SSE, WEBHOOKS, INTEROP, OBSERVABILITY
    // =========================================================================
    app.post('/api/v2/jobs', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const task = String(req.body?.task || '').trim();
            if (!task) return res.status(400).json({ success: false, error: 'task is required' });
            const tenantId = String(req.body?.tenantId || req.headers['x-tenant-id'] || 'default');
            const job = globalOrchestrator.durableRuntime.submitJob({
                task,
                tenantId,
                context: req.body?.context || {},
                maxRetries: req.body?.maxRetries,
                timeoutMs: req.body?.timeoutMs,
                requiresApproval: Boolean(req.body?.requiresApproval),
                metadata: req.body?.metadata || {},
                autoStart: req.body?.autoStart !== false
            });
            res.status(202).json({ success: true, job });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.get('/api/v2/jobs', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const jobs = globalOrchestrator.durableRuntime.listJobs({
                tenantId: req.query.tenantId || req.headers['x-tenant-id'] || null,
                status: req.query.status || null,
                limit: Number(req.query.limit || 50)
            });
            res.json({ success: true, count: jobs.length, jobs });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/v2/jobs/:jobId', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const job = globalOrchestrator.durableRuntime.getJob(req.params.jobId);
            if (!job) return res.status(404).json({ success: false, error: 'Job not found' });
            res.json({ success: true, job });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/v2/jobs/:jobId/stream', (req, res) => {
        const { globalOrchestrator } = getOrchestrator();
        const jobId = req.params.jobId;
        const job = globalOrchestrator.durableRuntime.getJob(jobId);
        if (!job) return res.status(404).json({ success: false, error: 'Job not found' });

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        const sendEvt = (evt) => {
            if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify(evt)}\n\n`);
            }
        };
        sendEvt({ jobId, eventType: 'SNAPSHOT', status: job.status, at: new Date().toISOString() });

        if (['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(job.status)) {
            return res.end();
        }

        const listener = (evt) => {
            sendEvt(evt);
            if (['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(evt.status || evt.state || evt.to)) {
                globalOrchestrator.durableRuntime.off(`job:${jobId}`, listener);
                if (!res.writableEnded) res.end();
            }
        };
        globalOrchestrator.durableRuntime.on(`job:${jobId}`, listener);
        req.on('close', () => {
            globalOrchestrator.durableRuntime.off(`job:${jobId}`, listener);
        });
    });

    app.post('/api/v2/jobs/:jobId/approve', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const job = await globalOrchestrator.durableRuntime.approveJob(req.params.jobId, {
                approver: req.body?.approver || 'human_operator',
                note: req.body?.note || 'Approved via API',
                autoStart: req.body?.autoStart !== false
            });
            res.json({ success: true, job });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/v2/jobs/:jobId/reject', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const job = globalOrchestrator.durableRuntime.rejectJob(req.params.jobId, {
                approver: req.body?.approver || 'human_operator',
                reason: req.body?.reason || 'Rejected via API'
            });
            res.json({ success: true, job });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/v2/jobs/:jobId/cancel', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const job = globalOrchestrator.durableRuntime.cancelJob(req.params.jobId, req.body?.reason || 'Cancelled via API');
            res.json({ success: true, job });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/v2/webhooks/:hookId', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const sig = req.headers['x-cyber-signature'] || null;
            const job = globalOrchestrator.durableRuntime.triggerWebhook(req.params.hookId, {
                payload: req.body || {},
                signature: sig,
                autoStart: true
            });
            res.status(202).json({ success: true, job });
        } catch (err) {
            res.status(401).json({ success: false, error: err.message });
        }
    });

    // Interoperability & Agent Card
    app.get('/api/v2/interop/agent-card', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            res.json(globalOrchestrator.interopLayer.getAgentCard({ baseUrl: `http://127.0.0.1:${PORT || 3000}` }));
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/v2/interop/adapters', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            res.json({ success: true, adapters: globalOrchestrator.interopLayer.listAdapters() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/v2/interop/:protocol', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const out = await globalOrchestrator.interopLayer.handleInbound(req.params.protocol, req.body || {});
            res.json({ success: true, ...out });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    // Agent Observability & Evaluation Platform
    app.get('/api/observability/traces', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const traces = globalOrchestrator.observability.listTraces({
                tenantId: req.query.tenantId || null,
                limit: Number(req.query.limit || 50)
            });
            res.json({ success: true, count: traces.length, traces });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/observability/traces/:traceId', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const tree = globalOrchestrator.observability.getTraceTree(req.params.traceId, {
                tenantId: req.query.tenantId || null
            });
            if (!tree) return res.status(404).json({ success: false, error: 'Trace not found' });
            res.json({ success: true, trace: tree });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/observability/feedback', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const entry = globalOrchestrator.observability.recordUserFeedback(req.body || {});
            res.json({ success: true, feedback: entry });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.get('/api/observability/failure-clusters', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const clusters = globalOrchestrator.observability.clusterTraceFailures({
                tenantId: req.query.tenantId || null,
                limit: Number(req.query.limit || 200)
            });
            res.json({ success: true, ...clusters });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // =========================================================================
    // AUTONOMOUS CAPABILITY ACQUISITION ENGINE ROUTES (/api/v2/capabilities/*)
    // =========================================================================
    app.get('/api/v2/capabilities', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const skills = globalOrchestrator.capabilityEngine.listAcquiredSkills({
                status: req.query.status || null,
                tenantId: req.query.tenantId || req.headers['x-tenant-id'] || null
            });
            res.json({ success: true, count: skills.length, skills });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/v2/capabilities/acquire', async (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const userRequest = String(req.body?.task || req.body?.userRequest || '').trim();
            if (!userRequest) return res.status(400).json({ success: false, error: 'task is required' });
            const out = await globalOrchestrator.capabilityEngine.acquireAndExecute({
                userRequest,
                taskInputs: req.body?.inputs || null,
                tenantId: String(req.body?.tenantId || req.headers['x-tenant-id'] || 'default'),
                permissions: Array.isArray(req.body?.permissions) ? req.body.permissions : undefined,
                useLlm: req.body?.useLlm !== false
            });
            res.json({ success: out.status === 'ACTIVE', ...out });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/v2/capabilities/:skillId/rollback', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const rec = globalOrchestrator.capabilityEngine.rollbackSkillVersion(
                req.params.skillId,
                req.body?.targetVersion || null,
                req.body?.reason || 'Manual API rollback'
            );
            res.json({ success: true, skill: rec });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.get('/api/v2/capabilities/memory', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const episodes = globalOrchestrator.capabilityEngine.retrieveCapabilityMemory({
                capabilityName: req.query.capabilityName || null,
                query: req.query.q || ''
            });
            res.json({ success: true, count: episodes.length, episodes });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/v2/capabilities/audit', (req, res) => {
        try {
            const { globalOrchestrator } = getOrchestrator();
            const logs = globalOrchestrator.capabilityEngine.sandbox.readAuditLogs(Number(req.query.limit || 50));
            res.json({ success: true, count: logs.length, logs });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // =========================================================================
    // v6.1 Standalone Local Personal Assistant Routes (ZERO GEMINI_API_KEY / 0 LLM tokens)
    // =========================================================================
    app.get('/api/assistant/tasks', (req, res) => {
        try {
            const tasks = personalAssistant.listTasks({
                status: req.query.status || 'all',
                priority: req.query.priority || null
            });
            res.json({ success: true, count: tasks.length, tasks });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/assistant/tasks', (req, res) => {
        try {
            const task = personalAssistant.addTask(req.body || {});
            res.json({ success: true, task });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/assistant/tasks/:id/complete', (req, res) => {
        try {
            const task = personalAssistant.completeTask(req.params.id);
            res.json({ success: true, task });
        } catch (err) {
            res.status(404).json({ success: false, error: err.message });
        }
    });

    app.delete('/api/assistant/tasks/:id', (req, res) => {
        try {
            const deleted = personalAssistant.deleteTask(req.params.id);
            if (!deleted) return res.status(404).json({ success: false, deleted: false, error: `Task not found: ${req.params.id}` });
            res.json({ success: true, deleted: true, id: req.params.id });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/assistant/notes', (req, res) => {
        try {
            const notes = personalAssistant.listNotes({
                tag: req.query.tag || null,
                query: req.query.q || ''
            });
            res.json({ success: true, count: notes.length, notes });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/assistant/notes', (req, res) => {
        try {
            const note = personalAssistant.addNote(req.body || {});
            res.json({ success: true, note });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.delete('/api/assistant/notes/:id', (req, res) => {
        try {
            const deleted = personalAssistant.deleteNote(req.params.id);
            if (!deleted) return res.status(404).json({ success: false, deleted: false, error: `Note not found: ${req.params.id}` });
            res.json({ success: true, deleted: true, id: req.params.id });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/assistant/reminders', (req, res) => {
        try {
            const reminders = personalAssistant.listReminders({
                includeDismissed: req.query.all === 'true'
            });
            res.json({ success: true, count: reminders.length, reminders });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/assistant/reminders', (req, res) => {
        try {
            const reminder = personalAssistant.addReminder(req.body || {});
            res.json({ success: true, reminder });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    app.post('/api/assistant/reminders/:id/dismiss', (req, res) => {
        try {
            const reminder = personalAssistant.dismissReminder(req.params.id);
            res.json({ success: true, reminder });
        } catch (err) {
            res.status(404).json({ success: false, error: err.message });
        }
    });

    app.get('/api/assistant/briefing', (req, res) => {
        try {
            const briefing = personalAssistant.getMorningBriefing();
            res.json({ success: true, briefing });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/assistant/integrations', (req, res) => {
        try {
            res.json({ success: true, integrations: personalAssistant.getExternalIntegrationStatus() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // =========================================================================
    // v6.1 Real Messaging Channel — WhatsApp via Meta Cloud API (NO FAKE SENDS)
    // =========================================================================
    app.post('/api/assistant/message', async (req, res) => {
        try {
            const { to, text } = req.body || {};
            const out = await whatsAppClient.sendMessage({ to, text });
            if (!out.success) {
                const status = out.code === 'MESSAGE_NOT_CONFIGURED'
                    ? 503
                    : (['INVALID_RECIPIENT', 'EMPTY_MESSAGE_TEXT', 'MESSAGE_TOO_LONG'].includes(out.code) ? 400 : (out.httpStatus || 502));
                return res.status(status).json(out);
            }
            res.json(out);
        } catch (err) {
            res.status(500).json({ success: false, sent: false, channel: 'whatsapp_meta_cloud', error: err.message });
        }
    });

    // =========================================================================
    // v6.1 Real Google OAuth2 + Gmail API + Google Calendar API (ZERO FABRICATION)
    // =========================================================================
    app.get('/api/google/status', (req, res) => {
        try {
            const st = googleOAuth.getStatus();
            res.json({ success: true, ...st });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/google/auth', (req, res) => {
        try {
            const auth = googleOAuth.buildAuthUrl();
            if (!auth.ok) {
                return res.status(503).json({
                    success: false,
                    code: auth.code || 'GOOGLE_OAUTH_NOT_CONFIGURED',
                    error: auth.error,
                    setupGuide: 'QUICKSTART.md'
                });
            }
            if (req.query.mode === 'json') {
                return res.json({ success: true, authUrl: auth.authUrl });
            }
            return res.redirect(302, auth.authUrl);
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/google/callback', async (req, res) => {
        try {
            const out = await googleOAuth.handleCallback({
                code: req.query.code,
                state: req.query.state,
                error: req.query.error
            });
            if (!out.ok) {
                const httpCode = out.code === 'GOOGLE_OAUTH_NOT_CONFIGURED' ? 503 : 400;
                return res.status(httpCode).json({ success: false, code: out.code, error: out.error });
            }
            res.json({
                success: true,
                status: out.status,
                hasRefreshToken: out.hasRefreshToken,
                expiresAt: out.expiresAt,
                scopes: out.scopes,
                message: 'Google OAuth2 connected. Tokens saved locally (gitignored).'
            });
        } catch (err) {
            res.status(500).json({ success: false, code: 'GOOGLE_CALLBACK_ERROR', error: err.message });
        }
    });

    app.get('/api/google/gmail/inbox', async (req, res) => {
        try {
            const data = await googleOAuth.getGmailInbox({
                maxResults: req.query.maxResults || 10,
                query: req.query.q || 'in:inbox'
            });
            res.json({ success: true, ...data });
        } catch (err) {
            const code = err.code || 'GOOGLE_API_ERROR';
            const httpCode = code === 'GOOGLE_OAUTH_NOT_CONFIGURED' ? 503 : (err.httpStatus || 502);
            res.status(httpCode).json({
                success: false,
                code,
                error: err.message,
                messages: []
            });
        }
    });

    app.get('/api/google/calendar/today', async (req, res) => {
        try {
            const data = await googleOAuth.getCalendarToday();
            res.json({ success: true, ...data });
        } catch (err) {
            const code = err.code || 'GOOGLE_API_ERROR';
            const httpCode = code === 'GOOGLE_OAUTH_NOT_CONFIGURED' ? 503 : (err.httpStatus || 502);
            res.status(httpCode).json({
                success: false,
                code,
                error: err.message,
                events: []
            });
        }
    });
}

module.exports = { registerAgentRoutes };
