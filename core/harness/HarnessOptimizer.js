/**
 * core/harness/HarnessOptimizer.js
 * V10 Top-Level Autonomous Meta-Learning & Recursive Self-Optimization Engine:
 *   Execution Trace -> TraceCollector -> TriggerPolicy -> Persistent StateManager/Scheduler
 *   -> Dynamic Propose (LLM + INV/DOM) -> Fair Isolated Pinned Probe -> Pareto Compose
 *   -> Multi-Axis Evidence Evaluation -> Multi-Objective Adoption/Rollback -> Evolutionary Reflection.
 */

const { HarnessRegistry } = require('./HarnessRegistry');
const { HarnessEvaluator } = require('./HarnessEvaluator');
const { HarnessReflection } = require('./HarnessReflection');
const { HarnessProposer, stripAnswerLeakage } = require('./HarnessProposer');
const { HarnessProbeRunner } = require('./HarnessProbeRunner');
const { HarnessComposer } = require('./HarnessComposer');
const { HarnessAdoptionManager } = require('./HarnessAdoptionManager');
const { ExperimentResourceController } = require('./ExperimentResourceController');
const { TokenBudgetManager } = require('./TokenBudgetManager');
const {
    ExecutionTraceCollector,
    HarnessTriggerPolicy,
    HarnessExecutionAdapter,
    HarnessOptimizationStateManager,
    BackgroundOptimizationScheduler
} = require('./HarnessLifecycle');

class HarnessOptimizer {
    /**
     * @param {object} [options] - Full dependency injection support.
     */
    constructor(options = {}) {
        this.baseDir = options.baseDir || process.cwd();
        this.modelRouter = options.modelRouter || null;
        this.defaultExecutor = typeof options.defaultExecutor === 'function' ? options.defaultExecutor : null;

        this.registry = options.registry || new HarnessRegistry(this.baseDir, options.registryOptions || {});
        this.tokenBudgetManager = options.tokenBudgetManager || new TokenBudgetManager(this.baseDir, options.budgetOptions || {});
        this.evaluator = options.evaluator || new HarnessEvaluator(this.baseDir, {
            verifier: options.verifier,
            perfBenchmark: options.perfBenchmark,
            registry: this.registry
        });
        this.reflection = options.reflection || new HarnessReflection(this.baseDir, {
            skillLibrary: options.skillLibrary
        });
        this.proposer = options.proposer || new HarnessProposer({
            registry: this.registry,
            reflection: this.reflection,
            llmProposer: options.llmProposer || null,
            modelRouter: this.modelRouter,
            callModelFn: options.callModelFn || null,
            tokenBudgetManager: this.tokenBudgetManager,
            poolKeys: options.poolKeys || []
        });
        this.resourceController = options.resourceController || new ExperimentResourceController({
            modelRouter: this.modelRouter,
            healthOptions: options.healthOptions || {},
            retryPolicy: options.retryPolicy || {},
            invalidationPolicy: options.invalidationPolicy || {}
        });
        this.probeRunner = options.probeRunner || new HarnessProbeRunner({
            registry: this.registry,
            baseDir: this.baseDir,
            resourceController: this.resourceController,
            modelRouter: this.modelRouter
        });
        this.composer = options.composer || new HarnessComposer({
            registry: this.registry,
            evaluator: this.evaluator
        });
        this.adoptionManager = options.adoptionManager || new HarnessAdoptionManager({
            registry: this.registry,
            evaluator: this.evaluator,
            policy: options.adoptionPolicy || {}
        });

        this.traceCollector = options.traceCollector || new ExecutionTraceCollector(this.baseDir);
        this.triggerPolicy = {
            minComplexityScore: 2,
            qualityThreshold: 82,
            latencyThresholdMs: 90000,
            cooldownMs: 60000,
            maxOptimizationBudgetTokens: 120000,
            windowSize: 6,
            windowFailureRateThreshold: 0.25,
            experienceMilestoneStep: 10,
            ...(options.triggerPolicy || {})
        };
        this.triggerPolicyEngine = options.triggerPolicyEngine || new HarnessTriggerPolicy(this.triggerPolicy);
        this.stateManager = options.stateManager || new HarnessOptimizationStateManager(this.baseDir);
        this._maxConcurrent = Number(options.maxConcurrent || 1);
        this.scheduler = options.scheduler || new BackgroundOptimizationScheduler({
            optimizer: this,
            stateManager: this.stateManager,
            maxConcurrent: this._maxConcurrent
        });

        // Restore persistent runtime counters across restarts (Phase 1 & 11)
        const persistedMeta = this.stateManager.loadOptimizerRuntimeMeta();
        this._lastOptimizationAt = Number(persistedMeta.lastOptimizationAt || 0);
        this._optimizationTokensSpent = Number(persistedMeta.optimizationTokensSpent || 0);
        this._runningCount = 0;
        this._mutexQueue = Promise.resolve();
        this._backgroundJobs = new Map();
    }

    /**
     * Attach live AgentOrchestrator so background optimization & restart recovery use real execution automatically.
     */
    bindOrchestrator(orchestrator) {
        if (!orchestrator) return this;
        if (!this.modelRouter && orchestrator.modelRouter) {
            this.modelRouter = orchestrator.modelRouter;
            this.resourceController.modelRouter = orchestrator.modelRouter;
            this.probeRunner.modelRouter = orchestrator.modelRouter;
            this.proposer.modelRouter = orchestrator.modelRouter;
        }
        this.defaultExecutor = HarnessExecutionAdapter.createOrchestratorExecutor(orchestrator);

        // Auto-wire live Dynamic LLM Proposer onto AgentOrchestrator._callModelApi if not explicitly injected
        if (!this.proposer.llmProposer && typeof orchestrator._callModelApi === 'function') {
            const { createDynamicLlmProposer } = require('./HarnessProposer');
            this.proposer.llmProposer = createDynamicLlmProposer({
                modelRouter: this.modelRouter,
                tokenBudgetManager: this.tokenBudgetManager,
                poolKeys: orchestrator.apiKeys || [],
                callModelFn: async ({ model, prompt, temperature, maxOutputTokens }) => {
                    const body = {
                        contents: [{ role: 'user', parts: [{ text: prompt }] }],
                        generationConfig: {
                            temperature: temperature ?? 0.25,
                            maxOutputTokens: maxOutputTokens || 2048
                        }
                    };
                    const candidates = Array.from(new Set([
                        model,
                        process.env.GEMINI_MODEL_FAST || 'gemini-3.5-flash-lite',
                        'gemini-3.1-flash-lite'
                    ].filter(Boolean)));
                    for (const m of candidates) {
                        const res = await orchestrator._callModelApi({
                            modelName: m,
                            requestBody: body,
                            timeoutMs: 30000,
                            maxApiRetries: 0
                        });
                        if (res && res.ok) {
                            const data = await res.json();
                            const parts = data?.candidates?.[0]?.content?.parts || [];
                            const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('\n').trim()
                                || parts.filter(p => p.text).map(p => p.text).join('\n').trim();
                            const usage = orchestrator._extractTokensFromResponseData
                                ? orchestrator._extractTokensFromResponseData(data, body, text)
                                : { totalTokens: data?.usageMetadata?.totalTokenCount || 0 };
                            return { text, tokenUsage: usage, modelUsed: m };
                        }
                        if (!res || (res.status !== 429 && res.status !== 503 && res.status !== 404)) break;
                    }
                    return { text: '', tokenUsage: { totalTokens: 0 } };
                }
            });
        }
        return this;
    }

    /**
     * In-process + cross-process lock serialization so concurrent cycles never corrupt registry or jobs.
     */
    async _withLock(fn) {
        let release;
        const next = new Promise(resolve => { release = resolve; });
        const prev = this._mutexQueue;
        this._mutexQueue = next;
        await prev;
        try {
            return await this.stateManager.withLock(fn);
        } finally {
            release();
        }
    }

    /**
     * Evaluate whether an execution trace warrants triggering Harness² optimization.
     */
    shouldTriggerOptimization(trace = {}, opts = {}) {
        return this.triggerPolicyEngine.evaluate(trace, {
            lastOptimizationAt: this._lastOptimizationAt,
            optimizationTokensSpent: this._optimizationTokensSpent,
            runningCount: this._runningCount,
            maxConcurrent: this._maxConcurrent,
            tokenBudgetManager: this.tokenBudgetManager,
            healthMonitor: this.resourceController.healthMonitor,
            modelRouter: this.modelRouter,
            pinnedModel: opts.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash',
            recentTraces: this.traceCollector.getRecentTraces({ domain: trace.domain || null, limit: 12 }),
            experienceCount: opts.experienceCount || trace.experienceCountSnapshot || 0,
            lastOptimizedExperienceCount: this.traceCollector.getLastOptimizedExperienceCount()
        }, opts);
    }

    /**
     * Automatic Phase 1 Entrypoint: ingest trace from any completed task -> analyze window -> conditionally schedule background optimization.
     */
    ingestCompletedTaskTrace(trace = {}, opts = {}) {
        const stored = this.traceCollector.recordTrace(trace);
        const autoAllowed = opts.autoOptimize === true
            || process.env.HARNESS2_AUTO_OPTIMIZE === 'true'
            || Boolean(this.defaultExecutor);

        if (!autoAllowed && opts.force !== true) {
            return { recorded: true, traceId: stored.traceId, scheduled: false, reason: 'auto_optimize_not_bound' };
        }

        const recentTraces = this.traceCollector.getRecentTraces({ domain: stored.domain, limit: 10 });
        const windowStats = this.traceCollector.analyzeTraceWindow(recentTraces);
        const check = this.shouldTriggerOptimization(trace, opts);
        if (!check.trigger) {
            return { recorded: true, traceId: stored.traceId, windowStats, scheduled: false, reason: check.reason };
        }

        const execFn = opts.executor || this.defaultExecutor;
        if (typeof execFn !== 'function') {
            return { recorded: true, traceId: stored.traceId, windowStats, scheduled: false, reason: 'no_executor_bound' };
        }

        const sched = this.scheduler.schedule({
            trace: {
                ...stored,
                traces: recentTraces.slice(-4),
                windowStats
            },
            tasks: opts.tasks || null,
            executor: execFn,
            policyOverrides: opts.policyOverrides || {},
            controlInvariants: opts.controlInvariants || {},
            reason: check.reason
        });

        return {
            recorded: true,
            traceId: stored.traceId,
            windowStats,
            ...sched
        };
    }

    /**
     * Full closed-loop Propose -> Fair Probe -> Pareto Compose -> Evaluate -> Adopt -> Reflect cycle.
     */
    async runOptimizationCycle({
        trace = {},
        tasks = null,
        executor = null,
        controlInvariants = {},
        maxConcurrency = 2,
        sequentialRounds = 1,
        policyOverrides = {},
        sessionId = null,
        optimizationRunId = null
    } = {}) {
        const effectiveExecutor = executor || this.defaultExecutor;
        if (typeof effectiveExecutor !== 'function') {
            throw new Error('HarnessOptimizer.runOptimizationCycle requires an executor(isolatedEnv, task, runIndex) function');
        }

        const runId = optimizationRunId || this.stateManager.generateRunId('opt');
        const effectiveSessionId = sessionId || runId;

        return this._withLock(async () => {
            if (!this.stateManager.getJob(runId)) {
                this.stateManager.createJob({
                    optimizationRunId: runId,
                    trace,
                    tasks,
                    policyOverrides,
                    controlInvariants,
                    reason: policyOverrides.force ? 'explicit_cycle' : 'lifecycle_cycle'
                });
            }

            this._runningCount++;
            this._lastOptimizationAt = Date.now();
            this.stateManager.saveOptimizerRuntimeMeta({ lastOptimizationAt: this._lastOptimizationAt });
            const cycleStart = Date.now();
            const benchmarkTasks = Array.isArray(tasks) && tasks.length > 0
                ? tasks
                : this.evaluator.getBenchmarkSuite(trace.domain ? [trace.domain] : null).slice(0, 4);

            // Hard budget & minimum-data guards (Section 5E & 5G)
            if (Array.isArray(tasks) && tasks.length === 0 && policyOverrides.allowDefaultOnEmptyTasks !== true) {
                this.stateManager.transitionJob(runId, 'COMPLETED', { result: { skipped: true, reason: 'insufficient_evaluation_data' } });
                return {
                    success: false,
                    skipped: true,
                    reason: 'insufficient_evaluation_data: empty benchmark task list rejected',
                    optimizationRunId: runId,
                    activeVersion: this.registry.getActiveSnapshot().version,
                    rounds: []
                };
            }
            const minTasksReq = Number(policyOverrides.minTasksRequired || 0);
            if (minTasksReq > 0 && benchmarkTasks.length < minTasksReq) {
                this.stateManager.transitionJob(runId, 'COMPLETED', { result: { skipped: true, reason: 'insufficient_evaluation_data' } });
                return {
                    success: false,
                    skipped: true,
                    reason: `insufficient_evaluation_data: ${benchmarkTasks.length} tasks < minTasksRequired (${minTasksReq})`,
                    optimizationRunId: runId,
                    activeVersion: this.registry.getActiveSnapshot().version,
                    rounds: []
                };
            }
            const budgetCap = Number(this.triggerPolicy?.maxOptimizationBudgetTokens || 120000);
            if (!policyOverrides.ignoreBudget && this._optimizationTokensSpent >= budgetCap) {
                this.stateManager.transitionJob(runId, 'COMPLETED', { result: { skipped: true, reason: 'optimization_budget_exhausted' } });
                return {
                    success: false,
                    skipped: true,
                    reason: `optimization_token_budget_exhausted (${this._optimizationTokensSpent} >= ${budgetCap})`,
                    optimizationRunId: runId,
                    activeVersion: this.registry.getActiveSnapshot().version,
                    rounds: []
                };
            }

            const roundReports = [];
            let workingTrace = stripAnswerLeakage(trace);
            let finalAdoptedSnapshot = null;
            let lastExperimentStatus = 'VALID';

            try {
                this.stateManager.transitionJob(runId, 'TRACE_ANALYSIS');
                for (let round = 1; round <= Math.max(1, sequentialRounds); round++) {
                    const baselineSnapshot = this.registry.getActiveSnapshot();

                    // 1. PROPOSE (Dynamic LLM + Invariant + Domain candidates, answer- & secret-free)
                    this.stateManager.transitionJob(runId, 'PROPOSING');
                    const proposalResult = await this.proposer.propose(workingTrace, {
                        baselineSnapshot,
                        maxCandidates: policyOverrides.maxCandidates
                    });

                    if (proposalResult.candidates.length === 0) {
                        roundReports.push({
                            round,
                            optimizationRunId: runId,
                            baselineVersion: baselineSnapshot.version,
                            skipped: true,
                            reason: 'No valid candidate configurations generated'
                        });
                        break;
                    }

                    // 2. PROBE baseline + candidates in strict isolation & fair interleaved order
                    this.stateManager.transitionJob(runId, 'PROBING');
                    const configsToProbe = [
                        { candidateId: 'baseline', components: baselineSnapshot.components },
                        ...proposalResult.candidates
                    ];
                    let probeOutcome = await this.probeRunner.probeMatrix({
                        sessionId: `${effectiveSessionId}_r${round}`,
                        optimizationRunId: runId,
                        configs: configsToProbe,
                        tasks: benchmarkTasks,
                        executor: effectiveExecutor,
                        controlInvariants: {
                            runsPerTask: policyOverrides.minRunsRequired || this.adoptionManager.policy.minRunsRequired || 2,
                            ...controlInvariants
                        },
                        maxConcurrency
                    });

                    // Retry invalidated transient 429/503 experiment ONCE after provider recovery if enabled
                    if (probeOutcome.experimentStatus === 'INVALID' && controlInvariants.retryOnInvalid !== false) {
                        const waitRes = await this.resourceController.healthMonitor.waitForRecovery({
                            modelRouter: this.modelRouter,
                            pinnedModel: probeOutcome.controlInvariants.model,
                            maxWaitMs: Number(controlInvariants.recoveryWaitMs || 2500)
                        });
                        if (waitRes.recovered && probeOutcome.fairnessAudit?.modelDriftCount === 0) {
                            probeOutcome = await this.probeRunner.probeMatrix({
                                sessionId: `${effectiveSessionId}_r${round}_retry`,
                                optimizationRunId: runId,
                                configs: configsToProbe,
                                tasks: benchmarkTasks,
                                executor: effectiveExecutor,
                                controlInvariants: probeOutcome.controlInvariants,
                                maxConcurrency,
                                resume: false
                            });
                        }
                    }

                    lastExperimentStatus = probeOutcome.experimentStatus;

                    // 3. EVALUATE baseline and every candidate empirically
                    this.stateManager.transitionJob(runId, 'EVALUATING');
                    const baselineEval = await this.evaluator.evaluateBatch(
                        probeOutcome.byCandidate.baseline.pairs,
                        { candidateSnapshot: baselineSnapshot, fairnessAudit: probeOutcome.fairnessAudit }
                    );

                    const candidateEvals = [];
                    for (const cand of proposalResult.candidates) {
                        const evalRep = await this.evaluator.evaluateBatch(
                            probeOutcome.byCandidate[cand.candidateId].pairs,
                            { candidateSnapshot: cand, fairnessAudit: probeOutcome.fairnessAudit }
                        );
                        candidateEvals.push({ candidate: cand, evalReport: evalRep });
                    }

                    // If experiment was poisoned by 429/503 asymmetry or model mismatch -> INVALIDATE & never adopt!
                    if (probeOutcome.experimentStatus === 'INVALID') {
                        const invReasons = probeOutcome.fairnessAudit?.reasons || ['Experiment failed fairness check'];
                        const tokensInvalid = (baselineEval.totalTokens || 0) +
                            candidateEvals.reduce((a, c) => a + (c.evalReport.totalTokens || 0), 0);
                        this._optimizationTokensSpent += tokensInvalid;
                        this.stateManager.saveOptimizerRuntimeMeta({ optimizationTokensSpent: this._optimizationTokensSpent });

                        this.reflection.recordOptimizationOutcome({
                            optimizationRunId: runId,
                            experimentId: probeOutcome.experimentId,
                            experimentConditions: probeOutcome.controlInvariants,
                            domain: proposalResult.domain,
                            adopted: false,
                            baselineVersion: baselineSnapshot.version,
                            cue: `Invalidated experiment for ${proposalResult.domain}`,
                            lesson: `Experiment ${probeOutcome.experimentId} marked INVALID: ${invReasons.join('; ')}`,
                            evidence: `Fairness score=${probeOutcome.fairnessAudit?.fairnessScore}, infraSpread=${probeOutcome.fairnessAudit?.infraSpread}`,
                            confidence: 'low',
                            rejectedReasons: invReasons
                        });

                        roundReports.push({
                            round,
                            optimizationRunId: runId,
                            experimentId: probeOutcome.experimentId,
                            experimentStatus: 'INVALID',
                            fairnessAudit: probeOutcome.fairnessAudit,
                            adoption: { adopted: false, baselineVersion: baselineSnapshot.version, adoptedVersion: null, reasons: invReasons },
                            tokensSpent: tokensInvalid
                        });
                        break;
                    }

                    // 4. COMPOSE contrastively (multiple Pareto-aware variants, avoiding blind bloat)
                    this.stateManager.transitionJob(runId, 'COMPOSING');
                    const composed = this.composer.compose(baselineSnapshot, baselineEval, candidateEvals);
                    const evaluatedMapByChecksum = new Map();
                    for (const ce of candidateEvals) {
                        evaluatedMapByChecksum.set(ce.candidate.checksum || ce.candidate.components && this.probeRunner.buildIsolatedEnv(ce.candidate, probeOutcome.controlInvariants).checksum, ce);
                    }

                    const composedVariantEvals = [];
                    const variantsToProbe = [];
                    for (const variant of (composed.composedVariants || [])) {
                        const existingMatch = candidateEvals.find(ce => {
                            const cs = this.registry.diffComponents(ce.candidate.components, variant.components);
                            return cs.modified.length === 0;
                        });
                        if (existingMatch) {
                            composedVariantEvals.push({ candidate: variant, evalReport: existingMatch.evalReport });
                        } else {
                            variantsToProbe.push(variant);
                        }
                    }

                    let extraComposedTokens = 0;
                    if (variantsToProbe.length > 0) {
                        const compProbe = await this.probeRunner.probeMatrix({
                            sessionId: `${effectiveSessionId}_r${round}_composed`,
                            optimizationRunId: runId,
                            configs: variantsToProbe.map(v => ({ candidateId: v.candidateId, components: v.components })),
                            tasks: benchmarkTasks,
                            executor: effectiveExecutor,
                            controlInvariants: probeOutcome.controlInvariants,
                            maxConcurrency
                        });
                        for (const v of variantsToProbe) {
                            const cEval = await this.evaluator.evaluateBatch(
                                compProbe.byCandidate[v.candidateId].pairs,
                                { candidateSnapshot: v, fairnessAudit: compProbe.fairnessAudit }
                            );
                            extraComposedTokens += cEval.totalTokens || 0;
                            composedVariantEvals.push({ candidate: v, evalReport: cEval });
                        }
                    }

                    // Select top composed summary for compatibility reporting, while passing ALL single + composed variants into Multi-Objective Adoption!
                    const allParetoPool = [...candidateEvals, ...composedVariantEvals];
                    const bestComposedItem = composedVariantEvals.slice().sort((a, b) => b.evalReport.meanWeightedScore - a.evalReport.meanWeightedScore)[0];
                    const primaryComposedObj = bestComposedItem ? bestComposedItem.candidate : composed;
                    const composedEval = bestComposedItem ? bestComposedItem.evalReport : baselineEval;

                    // 5. ADOPTION GATE (Pareto Frontier across ALL single & composed variants — never adopts inferior bloated composed over stronger Pareto winner!)
                    this.stateManager.transitionJob(runId, 'ADOPTING');
                    const adoption = allParetoPool.length > 0
                        ? this.adoptionManager.selectAndAdoptBest(baselineEval, allParetoPool, policyOverrides)
                        : {
                            adopted: false,
                            baselineVersion: baselineSnapshot.version,
                            adoptedVersion: null,
                            reasons: ['No valid candidate edits produced over baseline']
                        };

                    const tokensInRound =
                        (proposalResult.llmTokensSpent || 0) +
                        (baselineEval.totalTokens || 0) +
                        candidateEvals.reduce((acc, c) => acc + (c.evalReport.totalTokens || 0), 0) +
                        extraComposedTokens;
                    this._optimizationTokensSpent += tokensInRound;
                    this.tokenBudgetManager.record({
                        category: 'optimization',
                        taskId: runId,
                        domain: proposalResult.domain,
                        model: probeOutcome.controlInvariants.model,
                        totalTokens: tokensInRound,
                        success: true,
                        source: 'harness_optimization_round'
                    });

                    // 6. HARNESSING-LEVEL REFLECTION
                    this.stateManager.transitionJob(runId, 'REFLECTING');
                    const winnerEvalItem = adoption.adopted && adoption.selectedCandidateId
                        ? (allParetoPool.find(x => x.candidate.candidateId === adoption.selectedCandidateId) || { evalReport: composedEval, candidate: primaryComposedObj })
                        : { evalReport: composedEval, candidate: primaryComposedObj };

                    const comparison = this.evaluator.compareBaselineVsCandidate(baselineEval, winnerEvalItem.evalReport);
                    const adoptedSnap = adoption.adopted ? this.registry.getVersion(adoption.adoptedVersion) : null;
                    if (adoptedSnap) finalAdoptedSnapshot = adoptedSnap;

                    const modifiedList = adoptedSnap?.diff?.modified || primaryComposedObj.diff?.modified || [];
                    const lessonSummary = adoption.adopted
                        ? `Adopted ${adoption.selectedCandidateId || adoption.adoptedVersion} updating [${modifiedList.join(', ')}] improved weighted score ${baselineEval.meanWeightedScore} -> ${winnerEvalItem.evalReport.meanWeightedScore} (+${comparison.weightedDelta})`
                        : `Candidate edits tested for [${proposalResult.signatures.join(', ') || 'general'}] rejected: ${(adoption.reasons || []).join('; ')}`;

                    const reflectionRecord = this.reflection.recordOptimizationOutcome({
                        optimizationRunId: runId,
                        experimentId: probeOutcome.experimentId,
                        experimentConditions: probeOutcome.controlInvariants,
                        domain: proposalResult.domain,
                        adopted: adoption.adopted,
                        adoptedVersion: adoption.adoptedVersion,
                        baselineVersion: baselineSnapshot.version,
                        cue: `When encountering ${(proposalResult.signatures || []).join(', ') || proposalResult.domain} traces`,
                        lesson: lessonSummary,
                        evidence: `Experiment=${probeOutcome.experimentId} | Tasks=${benchmarkTasks.length} x ${probeOutcome.controlInvariants.runsPerTask} runs | baseline=${baselineEval.meanWeightedScore} -> winner=${winnerEvalItem.evalReport.meanWeightedScore} | tokenRatio=${comparison.tokenInflationRatio}x`,
                        confidence: adoption.adopted ? 'high' : 'low',
                        componentTargets: modifiedList,
                        metricsDelta: {
                            weightedDelta: comparison.weightedDelta,
                            passRateDelta: comparison.passRateDelta,
                            tokenDelta: comparison.tokenDelta,
                            tokenInflationRatio: comparison.tokenInflationRatio,
                            latencyDeltaMs: comparison.latencyDeltaMs
                        },
                        adoptedSnapshot: adoptedSnap,
                        rejectedReasons: adoption.adopted ? [] : (adoption.reasons || [])
                    });

                    const runtimeMeta = this.stateManager.loadOptimizerRuntimeMeta();
                    this.stateManager.saveOptimizerRuntimeMeta({
                        optimizationTokensSpent: this._optimizationTokensSpent,
                        totalRunsCompleted: (runtimeMeta.totalRunsCompleted || 0) + 1,
                        totalAdoptions: (runtimeMeta.totalAdoptions || 0) + (adoption.adopted ? 1 : 0)
                    });
                    if (workingTrace.experienceCountSnapshot) {
                        this.traceCollector.markExperienceMilestoneSynced(workingTrace.experienceCountSnapshot);
                    }

                    roundReports.push({
                        round,
                        optimizationRunId: runId,
                        experimentId: probeOutcome.experimentId,
                        experimentStatus: probeOutcome.experimentStatus,
                        fairnessAudit: probeOutcome.fairnessAudit,
                        baselineVersion: baselineSnapshot.version,
                        proposalsCount: proposalResult.candidates.length,
                        llmProposerUsed: proposalResult.llmUsed,
                        rejectedProposals: proposalResult.rejectedProposals,
                        baselineEval: {
                            meanWeightedScore: baselineEval.meanWeightedScore,
                            passRate: baselineEval.passRate,
                            totalTokens: baselineEval.totalTokens,
                            avgLatencyMs: baselineEval.avgLatencyMs,
                            meanDimensions: baselineEval.meanDimensions
                        },
                        candidateSummaries: allParetoPool.map(c => ({
                            candidateId: c.candidate.candidateId,
                            scope: c.candidate.scope,
                            meanWeightedScore: c.evalReport.meanWeightedScore,
                            passRate: c.evalReport.passRate,
                            totalTokens: c.evalReport.totalTokens,
                            disqualified: c.evalReport.disqualified
                        })),
                        composed: {
                            hasChanges: primaryComposedObj.hasChanges,
                            modified: primaryComposedObj.diff?.modified || [],
                            rejectedMerges: primaryComposedObj.rejectedMerges || [],
                            variantsTested: composedVariantEvals.length,
                            meanWeightedScore: composedEval.meanWeightedScore,
                            passRate: composedEval.passRate,
                            totalTokens: composedEval.totalTokens,
                            avgLatencyMs: composedEval.avgLatencyMs,
                            meanDimensions: composedEval.meanDimensions
                        },
                        adoption,
                        reflectionId: reflectionRecord.id,
                        tokensSpent: tokensInRound
                    });

                    if (!adoption.adopted) break;
                    workingTrace = { ...workingTrace, qualityScore: winnerEvalItem.evalReport.meanWeightedScore, errors: [] };
                }

                const latestActive = this.registry.getActiveSnapshot();
                const result = {
                    success: true,
                    optimizationRunId: runId,
                    sessionId: effectiveSessionId,
                    experimentStatus: lastExperimentStatus,
                    durationMs: Date.now() - cycleStart,
                    activeVersion: latestActive.version,
                    adoptedSnapshot: finalAdoptedSnapshot,
                    rounds: roundReports,
                    totalOptimizationTokensSpent: this._optimizationTokensSpent
                };
                this.stateManager.transitionJob(
                    runId,
                    lastExperimentStatus === 'INVALID' ? 'INVALIDATED' : 'COMPLETED',
                    { result: { optimizationRunId: runId, activeVersion: latestActive.version, adopted: Boolean(finalAdoptedSnapshot) } }
                );
                return result;
            } catch (err) {
                this.stateManager.transitionJob(runId, 'FAILED', { error: err.message });
                throw err;
            } finally {
                this._runningCount--;
            }
        });
    }

    /**
     * Schedule non-blocking persistent background optimization so interactive user requests return immediately.
     */
    scheduleBackgroundOptimization({ trace = {}, tasks = null, executor = null, policyOverrides = {}, controlInvariants = {} } = {}) {
        const check = this.shouldTriggerOptimization(trace, policyOverrides);
        if (!check.trigger) {
            return { scheduled: false, reason: check.reason };
        }
        const execFn = executor || this.defaultExecutor;
        const sched = this.scheduler.schedule({
            trace,
            tasks,
            executor: execFn,
            policyOverrides,
            controlInvariants,
            reason: check.reason
        });
        if (sched.scheduled) {
            this._backgroundJobs.set(sched.optimizationRunId, {
                jobId: sched.optimizationRunId,
                optimizationRunId: sched.optimizationRunId,
                status: 'queued',
                scheduledAt: new Date().toISOString(),
                reason: check.reason
            });
        }
        return sched;
    }

    recoverInterruptedJobs() {
        return this.scheduler.recoverInterruptedJobs({ executor: this.defaultExecutor });
    }

    /**
     * Explicit 8-stage closed-loop Harness² runner:
     * MONITOR -> DETECT -> DIAGNOSE -> PROPOSE -> EXPERIMENT -> EVALUATE -> ADOPT -> MONITOR_AGAIN (with auto-rollback).
     */
    async runContinuousMonitorAndOptimize({
        recentTraces = null,
        evalTasks = [],
        monitorTasks = null,
        executor = null,
        controlInvariants = {},
        policyOverrides = {},
        domain = null,
        maxAllowedScoreDrop = 2.0
    } = {}) {
        const execFn = executor || this.defaultExecutor;
        if (typeof execFn !== 'function') {
            throw new Error('runContinuousMonitorAndOptimize requires an isolated sandbox executor');
        }

        // 1. MONITOR
        const traces = Array.isArray(recentTraces)
            ? recentTraces
            : this.traceCollector.getRecentTraces({ domain, limit: 12 });
        const minTraces = Number(policyOverrides.minMonitorTraces ?? 2);
        const minTasks = Number(policyOverrides.minTasksRequired ?? 2);
        if (traces.length < minTraces || !Array.isArray(evalTasks) || evalTasks.length < minTasks) {
            return {
                stage: 'MONITOR',
                detectedIssues: false,
                adopted: false,
                rejectedForInsufficientData: true,
                reason: `insufficient_data (traces=${traces.length}/${minTraces}, evalTasks=${Array.isArray(evalTasks) ? evalTasks.length : 0}/${minTasks})`
            };
        }

        // 2. DETECT & 3. DIAGNOSE
        const windowStats = this.traceCollector.analyzeTraceWindow(traces);
        const triggerCheck = this.shouldTriggerOptimization({
            domain: domain || traces[traces.length - 1]?.domain || 'general',
            qualityScore: windowStats.avgQuality,
            errors: traces.flatMap(t => t.errors || []),
            verification: { verified: windowStats.unverifiedCount === 0 && windowStats.deficitCount === 0 }
        }, { ...policyOverrides, ignoreCooldown: true });

        if (!triggerCheck.trigger && policyOverrides.force !== true) {
            return {
                stage: 'DETECT',
                detectedIssues: false,
                adopted: false,
                windowStats,
                reason: triggerCheck.reason || 'baseline_healthy_no_optimization_needed'
            };
        }

        // 4. PROPOSE -> 5. EXPERIMENT -> 6. EVALUATE -> 7. ADOPT
        const cycleRes = await this.runOptimizationCycle({
            trace: {
                domain: domain || traces[traces.length - 1]?.domain || 'general',
                qualityScore: windowStats.avgQuality,
                traces,
                errors: traces.flatMap(t => t.errors || [])
            },
            tasks: evalTasks,
            executor: execFn,
            controlInvariants,
            maxConcurrency: Number(policyOverrides.maxConcurrency || controlInvariants.maxConcurrency || 2),
            policyOverrides: { minTasksRequired: minTasks, ...policyOverrides }
        });

        const adopted = Boolean(cycleRes.adoptedSnapshot);
        const lastRound = (cycleRes.rounds || []).slice(-1)[0] || null;
        let monitorAgain = null;
        let rolledBack = false;

        // 8. MONITOR AGAIN after adoption + automatic instant rollback if post-adoption regression occurs
        if (adopted) {
            const evalIdSet = new Set((evalTasks || []).map(t => t?.id).filter(Boolean));
            const hasDistinctMonitorSet = Array.isArray(monitorTasks)
                && monitorTasks.length > 0
                && monitorTasks.some(t => !evalIdSet.has(t?.id));
            const followUpTasks = (Array.isArray(monitorTasks) && monitorTasks.length > 0) ? monitorTasks : evalTasks;
            const postSnap = this.registry.getActiveSnapshot();
            const preSnap = this.registry.getVersion(cycleRes.baselineVersion) || { version: cycleRes.baselineVersion, components: this.registry.cloneActiveComponents() };
            const configsToMonitor = hasDistinctMonitorSet
                ? [
                    { candidateId: '__pre_monitor_baseline', components: preSnap.components },
                    { candidateId: postSnap.version, components: postSnap.components }
                ]
                : [{ candidateId: postSnap.version, components: postSnap.components }];
            const postProbe = await this.probeRunner.probeMatrix({
                sessionId: `monitor_again_${cycleRes.optimizationRunId}`,
                optimizationRunId: cycleRes.optimizationRunId,
                configs: configsToMonitor,
                tasks: followUpTasks,
                executor: execFn,
                controlInvariants: { runsPerTask: controlInvariants.runsPerTask || 2, ...controlInvariants },
                maxConcurrency: Number(policyOverrides.maxConcurrency || controlInvariants.maxConcurrency || 2)
            });
            const postEval = await this.evaluator.evaluateBatch(
                postProbe.byCandidate[postSnap.version].pairs,
                { candidateSnapshot: postSnap, fairnessAudit: postProbe.fairnessAudit }
            );
            let preReport;
            if (hasDistinctMonitorSet && postProbe.byCandidate.__pre_monitor_baseline) {
                const preMonitorEval = await this.evaluator.evaluateBatch(
                    postProbe.byCandidate.__pre_monitor_baseline.pairs,
                    { candidateSnapshot: preSnap, fairnessAudit: postProbe.fairnessAudit }
                );
                preReport = { meanWeightedScore: preMonitorEval.meanWeightedScore };
            } else {
                preReport = lastRound?.composed
                    ? { meanWeightedScore: lastRound.composed.meanWeightedScore }
                    : { meanWeightedScore: lastRound?.baselineEval?.meanWeightedScore || 0 };
            }
            monitorAgain = this.adoptionManager.checkAndRollbackOnRegression(postEval, preReport, maxAllowedScoreDrop);
            monitorAgain.postWeightedScore = postEval.meanWeightedScore;
            monitorAgain.baselineReferenceScore = preReport.meanWeightedScore;
            rolledBack = Boolean(monitorAgain.rolledBack);
        }

        return {
            stage: rolledBack ? 'MONITOR_AGAIN_ROLLED_BACK' : 'MONITOR_AGAIN',
            detectedIssues: true,
            triggerReason: triggerCheck.reason,
            windowStats,
            cycleResult: cycleRes,
            adopted: adopted && !rolledBack,
            adoptedVersion: rolledBack ? null : (cycleRes.adoptedSnapshot?.version || null),
            activeVersion: this.registry.getActiveSnapshot().version,
            monitorAgain,
            rolledBack
        };
    }

    async shutdown(options = {}) {
        return this.scheduler.shutdown(options);
    }

    getStatus() {
        const active = this.registry.getActiveSnapshot();
        const idx = this.registry.getIndex();
        return {
            activeVersion: active.version,
            activeChecksum: active.checksum,
            alwaysOnChars: active.alwaysOnChars,
            totalVersions: idx.versions.length,
            runningCount: this._runningCount,
            lastOptimizationAt: this._lastOptimizationAt,
            optimizationTokensSpent: this._optimizationTokensSpent,
            triggerPolicy: this.triggerPolicy,
            scheduler: this.scheduler.getStatus(),
            providerHealth: this.resourceController.healthMonitor.getHealthSummary(),
            costReport: this.tokenBudgetManager.getReport(),
            recentDecisions: this.adoptionManager.getDecisionHistory(10),
            recentReflections: this.reflection.getOptimizationHistory(10),
            quarantinedVersions: this.reflection.getQuarantinedVersions(),
            backgroundJobs: this.stateManager.listJobs(15)
        };
    }
}

module.exports = { HarnessOptimizer };
