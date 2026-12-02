/**
 * core/harness/HarnessOptimizer.js
 * Top-Level Google Research Harness² Recursive Self-Optimization Engine:
 *   Execution Trace -> Trigger Governance -> Propose (INV + DOM) -> Probe (Isolated, Controlled)
 *   -> Compose (Contrastive, Conflict-Free) -> Evaluate (Weighted + Security Disqualify)
 *   -> Adoption Manager -> Versioned Registry + Separated HarnessReflection Library -> Future Executions.
 */

const { HarnessRegistry } = require('./HarnessRegistry');
const { HarnessEvaluator } = require('./HarnessEvaluator');
const { HarnessReflection } = require('./HarnessReflection');
const { HarnessProposer, stripAnswerLeakage } = require('./HarnessProposer');
const { HarnessProbeRunner } = require('./HarnessProbeRunner');
const { HarnessComposer } = require('./HarnessComposer');
const { HarnessAdoptionManager } = require('./HarnessAdoptionManager');

class HarnessOptimizer {
    /**
     * @param {object} [options] - Full dependency injection support.
     */
    constructor(options = {}) {
        this.baseDir = options.baseDir || process.cwd();
        this.registry = options.registry || new HarnessRegistry(this.baseDir, options.registryOptions || {});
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
            llmProposer: options.llmProposer || null
        });
        this.probeRunner = options.probeRunner || new HarnessProbeRunner({
            registry: this.registry,
            baseDir: this.baseDir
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

        this.triggerPolicy = {
            minComplexityScore: 2,
            qualityThreshold: 82,
            latencyThresholdMs: 90000,
            cooldownMs: 60000,
            maxOptimizationBudgetTokens: 120000,
            ...(options.triggerPolicy || {})
        };

        this._lastOptimizationAt = 0;
        this._optimizationTokensSpent = 0;
        this._runningCount = 0;
        this._maxConcurrent = Number(options.maxConcurrent || 1);
        this._mutexQueue = Promise.resolve();
        this._backgroundJobs = new Map();
    }

    /**
     * Serialize mutating optimization cycles cleanly so concurrent optimization calls never corrupt registry state.
     */
    async _withLock(fn) {
        let release;
        const next = new Promise(resolve => { release = resolve; });
        const prev = this._mutexQueue;
        this._mutexQueue = next;
        await prev;
        try {
            return await fn();
        } finally {
            release();
        }
    }

    /**
     * Decide whether an execution trace warrants expensive Harness² recursive optimization.
     * Prevents wasting tokens optimizing trivial 'fast' clean queries.
     */
    shouldTriggerOptimization(trace = {}, opts = {}) {
        if (opts.force === true) {
            return { trigger: true, reason: 'explicit_force_trigger' };
        }
        if (trace.isBenchmark && !opts.allowBenchmarkTrigger) {
            return { trigger: false, reason: 'benchmark_auto_trigger_suppressed' };
        }
        const now = Date.now();
        if (now - this._lastOptimizationAt < this.triggerPolicy.cooldownMs && !opts.ignoreCooldown) {
            return { trigger: false, reason: 'cooldown_active' };
        }
        if (this._optimizationTokensSpent >= this.triggerPolicy.maxOptimizationBudgetTokens && !opts.ignoreBudget) {
            return { trigger: false, reason: 'optimization_token_budget_exhausted' };
        }
        if (this._runningCount >= this._maxConcurrent) {
            return { trigger: false, reason: 'concurrency_limit_reached' };
        }

        const qualityScore = Number(trace.qualityScore ?? 100);
        const verified = trace.verification ? trace.verification.verified !== false : true;
        const errCount = Array.isArray(trace.errors) ? trace.errors.length : (trace.error ? 1 : 0);
        const latencyMs = Number(trace.latencyMs || 0);
        const mode = String(trace.mode || 'standard').toLowerCase();
        const complexity = Number(trace.complexityScore ?? (mode === 'fast' ? 1 : 2));

        // Skip trivial fast tasks when clean & high quality
        if (mode === 'fast' && errCount === 0 && verified && qualityScore >= this.triggerPolicy.qualityThreshold) {
            return { trigger: false, reason: 'trivial_fast_task_clean' };
        }
        if (complexity < this.triggerPolicy.minComplexityScore && errCount === 0 && verified && qualityScore >= this.triggerPolicy.qualityThreshold) {
            return { trigger: false, reason: 'below_complexity_and_quality_thresholds' };
        }

        if (!verified) return { trigger: true, reason: 'verification_deficit' };
        if (errCount > 0) return { trigger: true, reason: 'execution_errors_detected' };
        if (qualityScore < this.triggerPolicy.qualityThreshold) return { trigger: true, reason: `low_quality_score_${qualityScore}` };
        if (latencyMs > this.triggerPolicy.latencyThresholdMs) return { trigger: true, reason: `high_latency_${latencyMs}ms` };

        return { trigger: false, reason: 'clean_high_performing_trace' };
    }

    /**
     * Full closed-loop Propose -> Probe -> Compose -> Evaluate -> Adopt -> Reflect cycle.
     * Supports sequential recursion depth `k >= 1` (`sequentialRounds`).
     */
    async runOptimizationCycle({
        trace = {},
        tasks = null,
        executor,
        controlInvariants = {},
        maxConcurrency = 2,
        sequentialRounds = 1,
        policyOverrides = {},
        sessionId = `opt_${Date.now()}`
    } = {}) {
        if (typeof executor !== 'function') {
            throw new Error('HarnessOptimizer.runOptimizationCycle requires an executor(isolatedEnv, task, runIndex) function');
        }

        return this._withLock(async () => {
            this._runningCount++;
            this._lastOptimizationAt = Date.now();
            const cycleStart = Date.now();
            const benchmarkTasks = Array.isArray(tasks) && tasks.length > 0
                ? tasks
                : this.evaluator.getBenchmarkSuite(trace.domain ? [trace.domain] : null).slice(0, 4);

            const roundReports = [];
            let workingTrace = stripAnswerLeakage(trace);
            let finalAdoptedSnapshot = null;

            try {
                for (let round = 1; round <= Math.max(1, sequentialRounds); round++) {
                    const baselineSnapshot = this.registry.getActiveSnapshot();

                    // 1. PROPOSE (Invariant + Domain candidates, answer-free)
                    const proposalResult = await this.proposer.propose(workingTrace, {
                        baselineSnapshot
                    });

                    if (proposalResult.candidates.length === 0) {
                        roundReports.push({
                            round,
                            baselineVersion: baselineSnapshot.version,
                            skipped: true,
                            reason: 'No valid candidate configurations generated'
                        });
                        break;
                    }

                    // 2. PROBE baseline + candidates in strict isolation
                    const configsToProbe = [
                        { candidateId: 'baseline', components: baselineSnapshot.components },
                        ...proposalResult.candidates
                    ];
                    const probeOutcome = await this.probeRunner.probeMatrix({
                        sessionId: `${sessionId}_r${round}`,
                        configs: configsToProbe,
                        tasks: benchmarkTasks,
                        executor,
                        controlInvariants: {
                            runsPerTask: policyOverrides.minRunsRequired || this.adoptionManager.policy.minRunsRequired || 2,
                            ...controlInvariants
                        },
                        maxConcurrency
                    });

                    // 3. Evaluate baseline and every candidate empirically
                    const baselineEval = await this.evaluator.evaluateBatch(
                        probeOutcome.byCandidate.baseline.pairs,
                        { candidateSnapshot: baselineSnapshot }
                    );

                    const candidateEvals = [];
                    for (const cand of proposalResult.candidates) {
                        const evalRep = await this.evaluator.evaluateBatch(
                            probeOutcome.byCandidate[cand.candidateId].pairs,
                            { candidateSnapshot: cand }
                        );
                        candidateEvals.push({ candidate: cand, evalReport: evalRep });
                    }

                    // 4. COMPOSE contrastively (conflict-free merge) + verify composed candidate via fresh probe if >1 edits merged
                    const composed = this.composer.compose(baselineSnapshot, baselineEval, candidateEvals);
                    let composedEval = baselineEval;

                    if (composed.hasChanges && composed.validation.valid) {
                        const bestSingle = candidateEvals
                            .slice()
                            .sort((a, b) => b.evalReport.meanWeightedScore - a.evalReport.meanWeightedScore)[0];

                        // If composition touched edits from multiple candidates (or single winning edit differs), probe composed directly!
                        const sourcesUsed = new Set(composed.editProvenance.map(p => p.sourceCandidateId));
                        if (sourcesUsed.size === 1 && bestSingle && sourcesUsed.has(bestSingle.candidate.candidateId)) {
                            composedEval = bestSingle.evalReport;
                        } else {
                            const compProbe = await this.probeRunner.probeMatrix({
                                sessionId: `${sessionId}_r${round}_composed`,
                                configs: [{ candidateId: composed.candidateId, components: composed.components }],
                                tasks: benchmarkTasks,
                                executor,
                                controlInvariants: probeOutcome.controlInvariants,
                                maxConcurrency
                            });
                            composedEval = await this.evaluator.evaluateBatch(
                                compProbe.byCandidate[composed.candidateId].pairs,
                                { candidateSnapshot: composed }
                            );
                        }
                    }

                    // 5. ADOPTION GATE (strict evidence & regression check)
                    const adoption = composed.hasChanges
                        ? this.adoptionManager.evaluateAndAdopt({
                            baselineReport: baselineEval,
                            candidateReport: composedEval,
                            candidateComponents: composed.components,
                            rationale: composed.rationale,
                            editProvenance: composed.editProvenance,
                            policyOverrides
                        })
                        : {
                            adopted: false,
                            baselineVersion: baselineSnapshot.version,
                            adoptedVersion: null,
                            reasons: ['Composed harness produced no winning changes over baseline']
                        };

                    // Track optimization token cost across baseline + candidate + composed probes
                    const tokensInRound =
                        (baselineEval.totalTokens || 0) +
                        candidateEvals.reduce((acc, c) => acc + (c.evalReport.totalTokens || 0), 0) +
                        (composedEval !== baselineEval && !candidateEvals.some(c => c.evalReport === composedEval) ? (composedEval.totalTokens || 0) : 0);
                    this._optimizationTokensSpent += tokensInRound;

                    // 6. HARNESSING-LEVEL REFLECTION (persist evidence-supported lesson to separated Harness library)
                    const comparison = this.evaluator.compareBaselineVsCandidate(baselineEval, composedEval);
                    const adoptedSnap = adoption.adopted ? this.registry.getVersion(adoption.adoptedVersion) : null;
                    if (adoptedSnap) finalAdoptedSnapshot = adoptedSnap;

                    const lessonSummary = adoption.adopted
                        ? `Updated [${composed.diff.modified.join(', ')}] improved weighted score from ${baselineEval.meanWeightedScore} to ${composedEval.meanWeightedScore} (+${comparison.weightedDelta})`
                        : `Candidate edits tested for [${proposalResult.signatures.join(', ') || 'general'}] did not pass adoption gate: ${(adoption.reasons || []).join('; ')}`;

                    const reflectionRecord = this.reflection.recordOptimizationOutcome({
                        domain: proposalResult.domain,
                        adopted: adoption.adopted,
                        adoptedVersion: adoption.adoptedVersion,
                        baselineVersion: baselineSnapshot.version,
                        cue: `When encountering ${(proposalResult.signatures || []).join(', ') || proposalResult.domain} traces`,
                        lesson: lessonSummary,
                        evidence: `Probed ${benchmarkTasks.length} task(s) across ${probeOutcome.controlInvariants.runsPerTask} run(s); baseline=${baselineEval.meanWeightedScore}, composed=${composedEval.meanWeightedScore}, passRate=${baselineEval.passRate}->${composedEval.passRate}`,
                        confidence: adoption.adopted ? 'high' : 'low',
                        componentTargets: composed.diff.modified,
                        metricsDelta: {
                            weightedDelta: comparison.weightedDelta,
                            passRateDelta: comparison.passRateDelta,
                            tokenDelta: comparison.tokenDelta,
                            latencyDeltaMs: comparison.latencyDeltaMs
                        },
                        adoptedSnapshot: adoptedSnap,
                        rejectedReasons: adoption.adopted ? [] : (adoption.reasons || [])
                    });

                    roundReports.push({
                        round,
                        baselineVersion: baselineSnapshot.version,
                        proposalsCount: proposalResult.candidates.length,
                        rejectedProposals: proposalResult.rejectedProposals,
                        baselineEval: {
                            meanWeightedScore: baselineEval.meanWeightedScore,
                            passRate: baselineEval.passRate,
                            totalTokens: baselineEval.totalTokens,
                            avgLatencyMs: baselineEval.avgLatencyMs,
                            meanDimensions: baselineEval.meanDimensions
                        },
                        candidateSummaries: candidateEvals.map(c => ({
                            candidateId: c.candidate.candidateId,
                            scope: c.candidate.scope,
                            meanWeightedScore: c.evalReport.meanWeightedScore,
                            passRate: c.evalReport.passRate,
                            disqualified: c.evalReport.disqualified
                        })),
                        composed: {
                            hasChanges: composed.hasChanges,
                            modified: composed.diff.modified,
                            rejectedMerges: composed.rejectedMerges,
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

                    // Sequential recursion feeds improved trace/state into next step if adopted
                    if (!adoption.adopted) break;
                    workingTrace = { ...workingTrace, qualityScore: composedEval.meanWeightedScore, errors: [] };
                }

                const latestActive = this.registry.getActiveSnapshot();
                return {
                    success: true,
                    sessionId,
                    durationMs: Date.now() - cycleStart,
                    activeVersion: latestActive.version,
                    adoptedSnapshot: finalAdoptedSnapshot,
                    rounds: roundReports,
                    totalOptimizationTokensSpent: this._optimizationTokensSpent
                };
            } finally {
                this._runningCount--;
            }
        });
    }

    /**
     * Schedule non-blocking background optimization so interactive user requests return immediately.
     */
    scheduleBackgroundOptimization({ trace = {}, tasks = null, executor, policyOverrides = {} } = {}) {
        const check = this.shouldTriggerOptimization(trace, policyOverrides);
        if (!check.trigger) {
            return { scheduled: false, reason: check.reason };
        }
        const jobId = `bg_opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const jobEntry = { jobId, status: 'queued', scheduledAt: new Date().toISOString(), reason: check.reason, result: null, error: null };
        this._backgroundJobs.set(jobId, jobEntry);

        setImmediate(async () => {
            jobEntry.status = 'running';
            try {
                jobEntry.result = await this.runOptimizationCycle({
                    trace,
                    tasks,
                    executor,
                    policyOverrides,
                    sessionId: jobId
                });
                jobEntry.status = 'completed';
            } catch (err) {
                jobEntry.status = 'failed';
                jobEntry.error = err.message;
            }
        });

        return { scheduled: true, jobId, reason: check.reason };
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
            optimizationTokensSpent: this._optimizationTokensSpent,
            triggerPolicy: this.triggerPolicy,
            recentDecisions: this.adoptionManager.getDecisionHistory(10),
            recentReflections: this.reflection.getOptimizationHistory(10),
            backgroundJobs: Array.from(this._backgroundJobs.values()).slice(-10)
        };
    }
}

module.exports = { HarnessOptimizer };
