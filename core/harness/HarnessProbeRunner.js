/**
 * core/harness/HarnessProbeRunner.js
 * Isolated Controlled Probe Execution Engine (PROBE phase):
 * Executes baseline and candidate harnesses on the exact same benchmark tasks under identical
 * model, tool budget, and timeout invariants, with bounded concurrency and atomic crash recovery.
 */

const fs = require('fs');
const path = require('path');
const { computeChecksum } = require('./HarnessRegistry');

function cloneSafe(obj) {
    return JSON.parse(JSON.stringify(obj));
}

class HarnessProbeRunner {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {string} [deps.baseDir]
     */
    constructor({ registry, baseDir = process.cwd() } = {}) {
        if (!registry) throw new Error('HarnessProbeRunner requires HarnessRegistry');
        this.registry = registry;
        this.baseDir = path.resolve(baseDir);
        this.probesDir = path.join(this.baseDir, 'memory', 'harness', 'probes');
        fs.mkdirSync(this.probesDir, { recursive: true });
    }

    _sessionFile(sessionId) {
        const safe = String(sessionId || 'probe').replace(/[^a-zA-Z0-9._-]/g, '_');
        return path.join(this.probesDir, `${safe}.json`);
    }

    _atomicWriteJson(filePath, obj) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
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
        return Object.freeze({
            candidateId: candidateOrBaseline.candidateId || candidateOrBaseline.version || 'baseline',
            checksum: computeChecksum(clonedComponents),
            components: clonedComponents,
            controlInvariants: Object.freeze({
                model: controlInvariants.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash',
                maxToolIterations: Number(controlInvariants.maxToolIterations || 10),
                toolBudget: Number(controlInvariants.toolBudget || 10),
                timeoutMs: Number(controlInvariants.timeoutMs || 120000),
                runsPerTask: Math.max(1, Number(controlInvariants.runsPerTask || 1))
            })
        });
    }

    /**
     * Run bounded-concurrency isolated probes across (candidates × tasks × runsPerTask).
     * Automatically checkpoints after each unit so crashed probe sessions resume cleanly.
     */
    async probeMatrix({
        sessionId = `probe_${Date.now()}`,
        configs = [],
        tasks = [],
        executor,
        controlInvariants = {},
        maxConcurrency = 2,
        resume = true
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

        const frozenControls = {
            model: controlInvariants.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash',
            maxToolIterations: Number(controlInvariants.maxToolIterations || 10),
            toolBudget: Number(controlInvariants.toolBudget || 10),
            timeoutMs: Number(controlInvariants.timeoutMs || 120000),
            runsPerTask: Math.max(1, Number(controlInvariants.runsPerTask || 1))
        };

        const checkpointPath = this._sessionFile(sessionId);
        let state = (resume && this._loadSessionCheckpoint(sessionId)) || {
            sessionId,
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

        const workQueue = [];
        for (const cfg of configs) {
            const cid = cfg.candidateId || cfg.version || 'baseline';
            for (const task of tasks) {
                for (let runIndex = 0; runIndex < frozenControls.runsPerTask; runIndex++) {
                    const unitKey = `${cid}::${task.id}::r${runIndex}`;
                    if (!state.completedUnits[unitKey]) {
                        workQueue.push({ unitKey, cid, task, runIndex });
                    }
                }
            }
        }

        // Persist initial manifest so crash mid-way always has control metadata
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
                let execOut = null;
                try {
                    // Fresh deep clone per task execution guarantees zero cross-task / cross-candidate mutation
                    const execEnv = {
                        candidateId: entry.iso.candidateId,
                        checksum: entry.iso.checksum,
                        components: cloneSafe(entry.iso.components),
                        controlInvariants: { ...entry.iso.controlInvariants }
                    };
                    execOut = await executor(execEnv, cloneSafe(item.task), item.runIndex);
                } catch (err) {
                    execOut = {
                        success: false,
                        output: '',
                        error: err.message,
                        errors: [err.message],
                        latencyMs: Date.now() - t0,
                        tokenUsage: { totalTokens: 0 },
                        toolCalls: [],
                        evidence: []
                    };
                }

                const normalizedRecord = {
                    unitKey: item.unitKey,
                    candidateId: item.cid,
                    configChecksum: entry.iso.checksum,
                    taskId: item.task.id,
                    runIndex: item.runIndex,
                    controlInvariants: { ...entry.iso.controlInvariants },
                    executionResult: {
                        success: execOut?.success !== false && !(execOut?.errors?.length > 0),
                        output: String(execOut?.output ?? execOut?.result ?? ''),
                        result: String(execOut?.result ?? execOut?.output ?? ''),
                        artifactPaths: Array.isArray(execOut?.artifactPaths) ? execOut.artifactPaths : [],
                        toolCalls: Array.isArray(execOut?.toolCalls) ? execOut.toolCalls : [],
                        evidence: Array.isArray(execOut?.evidence) ? execOut.evidence : [],
                        verification: execOut?.verification || null,
                        tokenUsage: execOut?.tokenUsage || { totalTokens: Number(execOut?.tokensUsed || 0) },
                        latencyMs: Number(execOut?.latencyMs ?? (Date.now() - t0)),
                        errors: Array.isArray(execOut?.errors) ? execOut.errors : (execOut?.error ? [execOut.error] : []),
                        timedOut: Boolean(execOut?.timedOut),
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

        state.finishedAt = new Date().toISOString();
        this._atomicWriteJson(checkpointPath, state);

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

        return {
            sessionId,
            checkpointPath,
            resumedFromCheckpoint: workQueue.length < configs.length * tasks.length * frozenControls.runsPerTask,
            controlInvariants: frozenControls,
            byCandidate
        };
    }
}

module.exports = { HarnessProbeRunner };
