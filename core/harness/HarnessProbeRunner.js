/**
 * core/harness/HarnessProbeRunner.js
 * Isolated Controlled Probe Execution Engine (PROBE phase — V10 Fair Experiment Engine):
 * - Freezes full control invariants (model, modelVersion, provider, samplingParams, toolBudget, timeout, cachePolicy, retryPolicy, seed)
 * - Enforces strict model pinning during probes (zero silent model downgrade)
 * - Interleaves / seeded-randomizes execution order across baseline and candidates
 * - Tracks pre/post QuotaStateSnapshot and evaluates ExperimentInvalidationPolicy fairness
 * - Saves atomic per-unit checkpoints & full reproducibility manifests
 */

const fs = require('fs');
const path = require('path');
const { computeChecksum } = require('./HarnessRegistry');
const {
    QuotaStateSnapshot,
    ExperimentResourceController
} = require('./ExperimentResourceController');

function cloneSafe(obj) {
    return JSON.parse(JSON.stringify(obj));
}

class HarnessProbeRunner {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {string} [deps.baseDir]
     * @param {ExperimentResourceController} [deps.resourceController]
     * @param {object} [deps.modelRouter]
     */
    constructor({ registry, baseDir = process.cwd(), resourceController = null, modelRouter = null } = {}) {
        if (!registry) throw new Error('HarnessProbeRunner requires HarnessRegistry');
        this.registry = registry;
        this.baseDir = path.resolve(baseDir);
        this.probesDir = path.join(this.baseDir, 'memory', 'harness', 'probes');
        this.experimentsDir = path.join(this.baseDir, 'memory', 'harness', 'experiments');
        this.modelRouter = modelRouter || null;
        this.resourceController = resourceController || new ExperimentResourceController({
            modelRouter: this.modelRouter
        });
        fs.mkdirSync(this.probesDir, { recursive: true });
        fs.mkdirSync(this.experimentsDir, { recursive: true });
    }

    _sessionFile(sessionId) {
        const safe = String(sessionId || 'probe').replace(/[^a-zA-Z0-9._-]/g, '_');
        return path.join(this.probesDir, `${safe}.json`);
    }

    _experimentFile(experimentId) {
        const safe = String(experimentId || 'exp').replace(/[^a-zA-Z0-9._-]/g, '_');
        return path.join(this.experimentsDir, `${safe}.json`);
    }

    _atomicWriteJson(filePath, obj) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
        const bak = `${filePath}.bak`;
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
        if (fs.existsSync(filePath)) {
            try { fs.copyFileSync(filePath, bak); } catch (_) {}
        }
        fs.renameSync(tmp, filePath);
    }

    _loadSessionCheckpoint(sessionId) {
        const fp = this._sessionFile(sessionId);
        if (!fs.existsSync(fp)) return null;
        try {
            return JSON.parse(fs.readFileSync(fp, 'utf8'));
        } catch (err) {
            const bak = `${fp}.bak`;
            if (fs.existsSync(bak)) {
                try { return JSON.parse(fs.readFileSync(bak, 'utf8')); } catch (_) {}
            }
            return null;
        }
    }

    /**
     * Build a sealed immutable execution environment snapshot for one candidate probe.
     */
    buildIsolatedEnv(candidateOrBaseline, controlInvariants = {}) {
        const rawComponents = candidateOrBaseline.components || candidateOrBaseline;
        const clonedComponents = this.registry.normalizeComponents(cloneSafe(rawComponents));
        const validation = this.registry.validateSnapshot(clonedComponents);
        if (!validation.valid) {
            throw new Error(`Probe blocked: candidate failed validation (${validation.errors.join(' | ')})`);
        }
        const frozenControls = controlInvariants.experimentId
            ? controlInvariants
            : this.resourceController.freezeControlInvariants(controlInvariants, [], [], { baseDir: this.baseDir });

        return Object.freeze({
            candidateId: candidateOrBaseline.candidateId || candidateOrBaseline.version || 'baseline',
            checksum: computeChecksum(clonedComponents),
            components: clonedComponents,
            controlInvariants: frozenControls
        });
    }

    /**
     * Run bounded-concurrency isolated, interleaved probes across (configs x tasks x runsPerTask).
     * Automatically checkpoints after each unit, tracks quota/infra fairness, and invalidates poisoned experiments.
     */
    async probeMatrix({
        sessionId = `probe_${Date.now()}`,
        configs = [],
        tasks = [],
        executor,
        controlInvariants = {},
        maxConcurrency = 2,
        resume = true,
        randomizeSchedule = true,
        optimizationRunId = null,
        poolKeys = []
    }) {
        if (typeof executor !== 'function') {
            throw new Error('HarnessProbeRunner.probeMatrix requires an async executor(isolatedEnv, task, runIndex) function');
        }
        if (!Array.isArray(configs) || configs.length === 0) {
            throw new Error('HarnessProbeRunner.probeMatrix requires at least one configuration');
        }
        if (!Array.isArray(tasks) || tasks.length === 0) {
            throw new Error('HarnessProbeRunner.probeMatrix requires at least one task');
        }

        const frozenControls = this.resourceController.freezeControlInvariants(
            { ...controlInvariants, optimizationRunId },
            configs,
            tasks,
            { baseDir: this.baseDir, sessionId, maxConcurrency }
        );

        const checkpointPath = this._sessionFile(sessionId);
        let state = (resume && this._loadSessionCheckpoint(sessionId)) || {
            sessionId,
            experimentId: frozenControls.experimentId,
            optimizationRunId,
            startedAt: new Date().toISOString(),
            controlInvariants: frozenControls,
            completedUnits: {}
        };

        // Pre-validate & freeze isolated environments BEFORE running any unit
        const isolatedMap = new Map();
        for (const cfg of configs) {
            const iso = this.buildIsolatedEnv(cfg, frozenControls);
            isolatedMap.set(iso.candidateId, { cfg, iso });
        }

        // Capture quota state BEFORE experiment execution
        const activeRouter = controlInvariants.modelRouter || this.modelRouter;
        const quotaBefore = QuotaStateSnapshot.capture(activeRouter, poolKeys);

        // Build fair interleaved & seeded schedule rather than sequential config blocks
        const fullSchedule = this.resourceController.buildInterleavedSchedule(
            configs,
            tasks,
            frozenControls.runsPerTask,
            {
                randomize: randomizeSchedule && frozenControls.interleavedSchedule,
                seed: `${frozenControls.seed}_${sessionId}`
            }
        );

        const workQueue = fullSchedule.filter(item => !state.completedUnits[item.unitKey]);

        // Persist initial manifest so crash mid-way always preserves control metadata
        this._atomicWriteJson(checkpointPath, state);

        let writeLock = Promise.resolve();
        const persistUnit = (unitKey, record) => {
            writeLock = writeLock.then(() => {
                state.completedUnits[unitKey] = record;
                this._atomicWriteJson(checkpointPath, state);
            });
            return writeLock;
        };

        const workerCount = Math.max(1, Math.min(Number(maxConcurrency || 2), workQueue.length || 1));
        let cursor = 0;

        const worker = async () => {
            while (true) {
                const idx = cursor++;
                if (idx >= workQueue.length) break;
                const item = workQueue[idx];
                const entry = isolatedMap.get(item.cid);
                const t0 = Date.now();

                // Fresh deep clone per task execution guarantees zero cross-task / cross-candidate mutation
                const execEnv = {
                    experimentId: frozenControls.experimentId,
                    optimizationRunId,
                    candidateId: entry.iso.candidateId,
                    checksum: entry.iso.checksum,
                    components: cloneSafe(entry.iso.components),
                    controlInvariants: cloneSafe(entry.iso.controlInvariants)
                };

                const execOut = await this.resourceController.executeUnitWithRetry(
                    executor,
                    execEnv,
                    cloneSafe(item.task),
                    item.runIndex,
                    `${frozenControls.seed}_${item.unitKey}`
                );

                const tokenUsageObj = execOut?.tokenUsage || { totalTokens: Number(execOut?.tokensUsed || 0) };
                const tokenInput = Number(tokenUsageObj.promptTokens || tokenUsageObj.inputTokens || 0);
                const tokenOutput = Number(tokenUsageObj.completionTokens || tokenUsageObj.outputTokens || 0);
                const totalTokens = Number(tokenUsageObj.totalTokens || (tokenInput + tokenOutput) || 0);
                const errorsList = Array.isArray(execOut?.errors) ? execOut.errors : (execOut?.error ? [execOut.error] : []);
                const toolCallsList = Array.isArray(execOut?.toolCalls) ? execOut.toolCalls : [];

                const normalizedRecord = {
                    experimentId: frozenControls.experimentId,
                    optimizationRunId: optimizationRunId || null,
                    unitKey: item.unitKey,
                    schedulePosition: item.schedulePosition,
                    candidateId: item.cid,
                    configChecksum: entry.iso.checksum,
                    taskId: item.task.id,
                    runIndex: item.runIndex,
                    model: execOut?.modelUsed || frozenControls.model,
                    provider: execOut?.provider || frozenControls.provider,
                    startTimestamp: execOut?.startTimestamp || new Date(t0).toISOString(),
                    endTimestamp: execOut?.endTimestamp || new Date().toISOString(),
                    attempts: Number(execOut?.attempts || 1),
                    controlInvariants: cloneSafe(frozenControls),
                    executionResult: {
                        success: execOut?.success !== false && errorsList.length === 0,
                        output: String(execOut?.output ?? execOut?.result ?? ''),
                        result: String(execOut?.result ?? execOut?.output ?? ''),
                        artifactPaths: Array.isArray(execOut?.artifactPaths) ? execOut.artifactPaths : [],
                        toolCalls: toolCallsList,
                        evidence: Array.isArray(execOut?.evidence) ? execOut.evidence : [],
                        verification: execOut?.verification || null,
                        tokenUsage: {
                            promptTokens: tokenInput,
                            completionTokens: tokenOutput,
                            totalTokens
                        },
                        tokenBreakdown: execOut?.tokenBreakdown || null,
                        latencyMs: Number(execOut?.latencyMs ?? (Date.now() - t0)),
                        errors: errorsList,
                        timedOut: Boolean(execOut?.timedOut),
                        infraFailure: Boolean(execOut?.infraFailure),
                        infraFailureReason: execOut?.infraFailureReason || null,
                        httpStatus: Number(execOut?.httpStatus || 200),
                        modelUsed: execOut?.modelUsed || frozenControls.model,
                        provider: execOut?.provider || frozenControls.provider,
                        securityFlags: Array.isArray(execOut?.securityFlags) ? execOut.securityFlags : [],
                        trace: execOut?.trace || null
                    },
                    completedAt: new Date().toISOString()
                };

                await persistUnit(item.unitKey, normalizedRecord);
            }
        };

        if (workQueue.length > 0) {
            await Promise.all(Array.from({ length: workerCount }, () => worker()));
        }

        const quotaAfter = QuotaStateSnapshot.capture(activeRouter, poolKeys);

        // Organize outputs strictly in deterministic order by candidate -> task -> runIndex
        const byCandidate = {};
        for (const cfg of configs) {
            const cid = cfg.candidateId || cfg.version || 'baseline';
            const pairs = [];
            for (const task of tasks) {
                for (let runIndex = 0; runIndex < frozenControls.runsPerTask; runIndex++) {
                    const unitKey = `${cid}::${task.id}::r${runIndex}`;
                    const unit = state.completedUnits[unitKey];
                    if (unit) {
                        pairs.push({ task, runIndex, executionResult: unit.executionResult });
                    }
                }
            }
            byCandidate[cid] = {
                candidate: cfg,
                checksum: isolatedMap.get(cid).iso.checksum,
                pairs
            };
        }

        const fairnessAudit = this.resourceController.invalidationPolicy.evaluateFairness({
            byCandidate,
            frozenControls,
            quotaBefore,
            quotaAfter
        });

        state.finishedAt = new Date().toISOString();
        state.experimentStatus = fairnessAudit.status;
        state.fairnessAudit = fairnessAudit;
        state.quotaBefore = quotaBefore;
        state.quotaAfter = quotaAfter;
        this._atomicWriteJson(checkpointPath, state);

        // Save full reproducibility manifest under memory/harness/experiments/
        const manifest = {
            experimentId: frozenControls.experimentId,
            sessionId,
            optimizationRunId,
            status: fairnessAudit.status,
            startedAt: state.startedAt,
            finishedAt: state.finishedAt,
            controlInvariants: frozenControls,
            scheduleOrder: fullSchedule.map(s => ({ unitKey: s.unitKey, position: s.schedulePosition })),
            quotaBefore,
            quotaAfter,
            fairnessAudit,
            units: Object.values(state.completedUnits).map(u => ({
                unitKey: u.unitKey,
                candidateId: u.candidateId,
                taskId: u.taskId,
                runIndex: u.runIndex,
                model: u.model,
                provider: u.provider,
                configChecksum: u.configChecksum,
                schedulePosition: u.schedulePosition,
                startTimestamp: u.startTimestamp,
                endTimestamp: u.endTimestamp,
                attempts: u.attempts,
                tokenUsage: u.executionResult?.tokenUsage,
                toolCallCount: u.executionResult?.toolCalls?.length || 0,
                latencyMs: u.executionResult?.latencyMs,
                infraFailure: u.executionResult?.infraFailure,
                infraFailureReason: u.executionResult?.infraFailureReason,
                errors: u.executionResult?.errors,
                verificationPassed: Boolean(u.executionResult?.verification?.verified ?? u.executionResult?.verification?.passed)
            }))
        };
        const experimentPath = this._experimentFile(frozenControls.experimentId);
        this._atomicWriteJson(experimentPath, manifest);

        return {
            sessionId,
            experimentId: frozenControls.experimentId,
            experimentStatus: fairnessAudit.status,
            experimentPath,
            checkpointPath,
            resumedFromCheckpoint: workQueue.length < fullSchedule.length,
            controlInvariants: frozenControls,
            fairnessAudit,
            quotaBefore,
            quotaAfter,
            schedule: fullSchedule.map(s => s.unitKey),
            byCandidate
        };
    }

    /**
     * Reload a saved reproducible experiment manifest by experimentId.
     */
    loadExperimentManifest(experimentId) {
        const fp = this._experimentFile(experimentId);
        if (!fs.existsSync(fp)) return null;
        try {
            return JSON.parse(fs.readFileSync(fp, 'utf8'));
        } catch (e) {
            return null;
        }
    }
}

module.exports = { HarnessProbeRunner };
