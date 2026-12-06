/**
 * core/evolution/AgentWorkManager.js
 * True Cyber Cognitive Work & Sub-Agent Lifecycle Manager (Strictly Distinct from OS Process Managers like PM2):
 *  - Tracks cognitive work items, delegated sub-tasks, active agent roles, & dependencies
 *  - Monitors task heartbeats and detects stalled / hung / failed agent work
 *  - Performs bounded automatic reassignment of stalled/failed work items
 *  - Audits sub-agent outputs & detects inter-agent conflicts before synthesis
 *  - Cancels obsolete or superseded work branches cleanly
 *  - Reconciles & resumes interrupted work from checkpoints upon server restart
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteJson, readJsonSafe } = require('../harness/HarnessLifecycle');
const { detectInterSourceContradictions } = require('../harness/EvidenceQualityAssessor');

const WORK_STATES = Object.freeze({
    QUEUED: 'QUEUED',
    RUNNING: 'RUNNING',
    STALLED: 'STALLED',
    CONFLICTED: 'CONFLICTED',
    PAUSED_HITL: 'PAUSED_HITL',
    REASSIGNED: 'REASSIGNED',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED',
    CANCELLED: 'CANCELLED'
});

const TERMINAL_WORK_STATES = new Set([
    WORK_STATES.COMPLETED,
    WORK_STATES.FAILED,
    WORK_STATES.CANCELLED
]);

class AgentWorkManager {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.ledgerPath = options.ledgerPath || path.join(this.baseDir, 'memory', 'evolution', 'work_ledger.json');
        this.checkpointManager = options.checkpointManager || null;
        this.governance = options.governance || null;
        this.defaultStallTimeoutMs = Number(options.stallTimeoutMs || 180000);
        this.maxReassignments = Number(options.maxReassignments || 2);
        this.maxLedgerEntries = Number(options.maxLedgerEntries || 250);
        fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
    }

    _readLedger() {
        const data = readJsonSafe(this.ledgerPath, { works: {} });
        return (data && typeof data.works === 'object' && data.works) ? data.works : {};
    }

    _writeLedger(works) {
        const keys = Object.keys(works);
        if (keys.length > this.maxLedgerEntries) {
            const sorted = keys.sort((a, b) => Date.parse(works[b]?.updatedAt || 0) - Date.parse(works[a]?.updatedAt || 0));
            const pruned = {};
            for (const k of sorted.slice(0, this.maxLedgerEntries)) pruned[k] = works[k];
            works = pruned;
        }
        atomicWriteJson(this.ledgerPath, {
            role: 'CyberWorkLifecycleManager (non-PM2 cognitive task supervisor)',
            updatedAt: new Date().toISOString(),
            works
        });
    }

    /**
     * Avoid unnecessary multi-agent fanout when a single specialist suffices.
     */
    shouldDelegateToSubagents(features = {}) {
        if (!features) return false;
        if (features.reasoningDepth <= 1 && !features.multiHopNeed) return false;
        return Boolean(features.multiHopNeed || features.reasoningDepth >= 3);
    }

    registerWork({
        workId = null,
        parentWorkId = null,
        goal = '',
        agentRole = 'developer',
        strategy = 'adaptive_verified',
        dependencies = [],
        stallTimeoutMs = null,
        maxTokenBudget = null,
        maxApiCalls = null,
        checkpointStage = null
    } = {}) {
        const id = String(workId || `wrk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
        const works = this._readLedger();
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        const rec = {
            workId: id,
            parentWorkId,
            pid: process.pid,
            goal: String(goal || '').slice(0, 500),
            agentRole: String(agentRole || 'developer'),
            strategy: String(strategy || 'adaptive_verified'),
            status: WORK_STATES.RUNNING,
            dependencies: Array.isArray(dependencies) ? dependencies : [],
            subtasks: [],
            subagentOutputs: {},
            conflicts: [],
            reassignments: [],
            stallTimeoutMs: Number(stallTimeoutMs || this.defaultStallTimeoutMs),
            budget: {
                maxTokenBudget: maxTokenBudget ? Number(maxTokenBudget) : null,
                maxApiCalls: maxApiCalls ? Number(maxApiCalls) : null,
                tokensUsed: 0,
                apiCallsUsed: 0,
                startedAtMs: nowMs,
                exceeded: null
            },
            lastHeartbeatAt: now,
            checkpointStage,
            createdAt: now,
            updatedAt: now,
            error: null
        };
        works[id] = rec;

        if (parentWorkId && works[parentWorkId]) {
            works[parentWorkId].subtasks = Array.from(new Set([...(works[parentWorkId].subtasks || []), id]));
            works[parentWorkId].updatedAt = now;
        }

        this._writeLedger(works);
        return rec;
    }

    heartbeat(workId, { progressNote = '', stepCount = null, agentRole = null, checkpointStage = null } = {}) {
        if (!workId) return null;
        const works = this._readLedger();
        const rec = works[workId];
        if (!rec || TERMINAL_WORK_STATES.has(rec.status)) return rec || null;
        const now = new Date().toISOString();
        rec.lastHeartbeatAt = now;
        rec.updatedAt = now;
        if (progressNote) rec.lastProgressNote = String(progressNote).slice(0, 240);
        if (stepCount !== null) rec.stepCount = Number(stepCount);
        if (agentRole) rec.agentRole = String(agentRole);
        if (checkpointStage) rec.checkpointStage = checkpointStage;
        this._writeLedger(works);
        return rec;
    }

    getWork(workId) {
        const works = this._readLedger();
        return works[workId] || null;
    }

    listWorks({ status = null, limit = 30 } = {}) {
        const works = Object.values(this._readLedger());
        const filtered = status ? works.filter(w => w.status === status) : works;
        return filtered
            .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
            .slice(0, limit);
    }

    /**
     * Detect stalled / hung tasks whose heartbeat exceeded stallTimeoutMs.
     */
    detectStalledWork(nowMs = Date.now()) {
        const works = this._readLedger();
        const stalled = [];
        let changed = false;

        for (const rec of Object.values(works)) {
            if (rec.status !== WORK_STATES.RUNNING && rec.status !== WORK_STATES.REASSIGNED) continue;
            const lastHb = Date.parse(rec.lastHeartbeatAt || rec.createdAt || 0);
            const limitMs = Number(rec.stallTimeoutMs || this.defaultStallTimeoutMs);
            if (lastHb > 0 && (nowMs - lastHb) > limitMs) {
                rec.status = WORK_STATES.STALLED;
                rec.updatedAt = new Date(nowMs).toISOString();
                rec.error = `Stalled: no heartbeat for ${Math.round((nowMs - lastHb) / 1000)}s (limit ${Math.round(limitMs / 1000)}s)`;
                stalled.push(rec);
                changed = true;
            }
        }
        if (changed) this._writeLedger(works);
        return stalled;
    }

    /**
     * Reassign a stalled/failed task to an alternate agent/strategy within bounded limits.
     */
    reassignWork(workId, { nextAgentRole = 'developer', nextStrategy = 'adaptive_verified', reason = 'stalled_or_failed' } = {}) {
        const works = this._readLedger();
        const rec = works[workId];
        if (!rec) return { reassigned: false, reason: 'work_not_found' };
        if (TERMINAL_WORK_STATES.has(rec.status)) return { reassigned: false, reason: `terminal_state_${rec.status}` };
        if ((rec.reassignments || []).length >= this.maxReassignments) {
            rec.status = WORK_STATES.FAILED;
            rec.error = `Exceeded max reassignments (${this.maxReassignments}): ${reason}`;
            rec.updatedAt = new Date().toISOString();
            this._writeLedger(works);
            return { reassigned: false, exhausted: true, reason: rec.error, work: rec };
        }

        const prevRole = rec.agentRole;
        const prevStrategy = rec.strategy;
        const now = new Date().toISOString();
        rec.reassignments.push({
            ts: now,
            fromAgent: prevRole,
            toAgent: nextAgentRole,
            fromStrategy: prevStrategy,
            toStrategy: nextStrategy,
            reason
        });
        rec.agentRole = nextAgentRole;
        rec.strategy = nextStrategy;
        rec.status = WORK_STATES.REASSIGNED;
        rec.lastHeartbeatAt = now;
        rec.updatedAt = now;
        this._writeLedger(works);

        if (this.governance) {
            this.governance.logAudit('WORK_REASSIGNED', { workId, prevRole, nextAgentRole, reason });
        }
        return { reassigned: true, work: rec };
    }

    /**
     * Audit sub-agent outputs and detect inter-worker disagreements or contradictions.
     */
    auditSubagentOutputs(workId, outputs = []) {
        const works = this._readLedger();
        const rec = works[workId];
        const normalizedOutputs = (Array.isArray(outputs) ? outputs : []).map((o, idx) => ({
            workerId: o.workerId || o.taskId || o.agent || `worker_${idx + 1}`,
            agent: o.agent || 'specialist',
            success: o.success !== false,
            text: String(o.response || o.output || o.result || '').trim(),
            evidenceCount: Array.isArray(o.evidence) ? o.evidence.length : 0
        }));

        const segments = normalizedOutputs.filter(o => o.text).map(o => ({ source: o.workerId, text: o.text }));
        const conflicts = segments.length >= 2 ? detectInterSourceContradictions(segments) : [];

        // Check differing explicit FINAL ANSWER values among workers
        const finals = normalizedOutputs
            .map(o => {
                const m = o.text.match(/FINAL ANSWER:\s*([^\n\r]+)/i);
                return m ? { workerId: o.workerId, answer: m[1].trim().toLowerCase() } : null;
            })
            .filter(Boolean);
        const uniqueFinals = Array.from(new Set(finals.map(f => f.answer)));
        if (uniqueFinals.length > 1) {
            conflicts.push({
                type: 'FINAL_ANSWER_MISMATCH',
                details: finals.map(f => `${f.workerId}=${f.answer}`).join(' vs ')
            });
        }

        const failedWorkers = normalizedOutputs.filter(o => !o.success).map(o => o.workerId);
        const hasConflicts = conflicts.length > 0;

        if (rec) {
            for (const o of normalizedOutputs) rec.subagentOutputs[o.workerId] = { success: o.success, len: o.text.length, evidenceCount: o.evidenceCount };
            rec.conflicts = conflicts;
            if (hasConflicts) rec.status = WORK_STATES.CONFLICTED;
            rec.updatedAt = new Date().toISOString();
            this._writeLedger(works);
        }

        return {
            workId,
            auditedWorkers: normalizedOutputs.length,
            failedWorkers,
            hasConflicts,
            conflicts,
            recommendation: hasConflicts ? 'ARBITRATE_OR_VERIFY_EVIDENCE' : (failedWorkers.length > 0 ? 'REASSIGN_FAILED_WORKERS' : 'CONSISTENT')
        };
    }

    /**
     * Cancel obsolete, superseded, or orphaned subtasks cleanly.
     */
    cancelObsoleteWork(workId, reason = 'superseded_or_obsolete') {
        const works = this._readLedger();
        const rec = works[workId];
        if (!rec) return { cancelled: false, reason: 'not_found' };

        const now = new Date().toISOString();
        const cancelledIds = [];
        const cancelOne = (id) => {
            const w = works[id];
            if (!w || TERMINAL_WORK_STATES.has(w.status)) return;
            w.status = WORK_STATES.CANCELLED;
            w.error = `Cancelled: ${reason}`;
            w.updatedAt = now;
            cancelledIds.push(id);
            for (const subId of (w.subtasks || [])) cancelOne(subId);
        };
        cancelOne(workId);
        this._writeLedger(works);
        return { cancelled: cancelledIds.length > 0, cancelledIds };
    }

    completeWork(workId, { success = true, verificationReport = null, error = null } = {}) {
        const works = this._readLedger();
        const rec = works[workId];
        if (!rec) return null;
        rec.status = success ? WORK_STATES.COMPLETED : WORK_STATES.FAILED;
        rec.error = error ? String(error) : null;
        if (verificationReport) {
            rec.verificationSummary = {
                taskCompleted: Boolean(verificationReport.taskCompleted),
                outputValidated: Boolean(verificationReport.outputValidated),
                evidenceVerified: Boolean(verificationReport.evidenceVerified),
                experienceValidated: Boolean(verificationReport.experienceValidated),
                principleValidated: Boolean(verificationReport.principleValidated),
                skillValidated: Boolean(verificationReport.skillValidated),
                userApproved: verificationReport.userApproved ?? null,
                confidence: verificationReport.confidence ?? null
            };
        }
        rec.updatedAt = new Date().toISOString();
        this._writeLedger(works);
        return rec;
    }

    /**
     * Inspect interrupted tasks after server reboot & attach checkpoint resumption state (without crashing).
     */
    reconcileOnBoot({ currentPid = process.pid } = {}) {
        const works = this._readLedger();
        const recoverable = [];
        let changed = false;
        const now = new Date().toISOString();

        for (const rec of Object.values(works)) {
            if (rec.status === WORK_STATES.RUNNING || rec.status === WORK_STATES.REASSIGNED || rec.status === WORK_STATES.STALLED) {
                if (rec.pid && rec.pid !== currentPid) {
                    const hasCheckpoint = this.checkpointManager ? Boolean(this.checkpointManager.loadCheckpoint(rec.workId)) : false;
                    rec.status = WORK_STATES.STALLED;
                    rec.interruptedByRestart = true;
                    rec.hasCheckpoint = hasCheckpoint;
                    rec.updatedAt = now;
                    recoverable.push({ workId: rec.workId, goal: rec.goal, hasCheckpoint, agentRole: rec.agentRole });
                    changed = true;
                }
            }
        }
        if (changed) this._writeLedger(works);
        return recoverable;
    }

    /**
     * Enforce live token / API-call / wall-clock budgets for an active work item.
     */
    recordBudgetUsage(workId, { tokensDelta = 0, apiCallsDelta = 0, nowMs = Date.now() } = {}) {
        if (!workId) return { allowed: true, exceededBudget: null };
        const works = this._readLedger();
        const rec = works[workId];
        if (!rec) return { allowed: true, exceededBudget: null };
        rec.budget = rec.budget || { maxTokenBudget: null, maxApiCalls: null, tokensUsed: 0, apiCallsUsed: 0, startedAtMs: Date.parse(rec.createdAt || nowMs) || nowMs, exceeded: null };
        rec.budget.tokensUsed += Math.max(0, Number(tokensDelta || 0));
        rec.budget.apiCallsUsed += Math.max(0, Number(apiCallsDelta || 0));

        let exceeded = null;
        if (rec.budget.maxTokenBudget && rec.budget.tokensUsed > rec.budget.maxTokenBudget) {
            exceeded = 'TOKEN_BUDGET_EXCEEDED';
        } else if (rec.budget.maxApiCalls && rec.budget.apiCallsUsed > rec.budget.maxApiCalls) {
            exceeded = 'API_CALL_BUDGET_EXCEEDED';
        } else if (rec.stallTimeoutMs && rec.budget.startedAtMs && (nowMs - rec.budget.startedAtMs) > rec.stallTimeoutMs) {
            exceeded = 'TIME_BUDGET_EXCEEDED';
        }
        if (exceeded) {
            rec.budget.exceeded = exceeded;
        }
        rec.updatedAt = new Date(nowMs).toISOString();
        this._writeLedger(works);
        return { allowed: !exceeded, exceededBudget: exceeded, budget: rec.budget };
    }

    /**
     * Active Manager/Phó Giám đốc supervision over a parallel execution wave:
     * detects stalled subtasks, performs bounded reassignment, cancels obsolete branches if goal done, and audits worker outputs.
     */
    superviseParallelWave(parentWorkId, { childWorkIds = [], outputs = [], cancelObsoleteIds = [], nowMs = Date.now() } = {}) {
        const stalledAll = this.detectStalledWork(nowMs);
        const childSet = new Set(childWorkIds);
        const stalledChildren = stalledAll.filter(w => childSet.has(w.workId) || w.parentWorkId === parentWorkId);
        const reassignments = [];

        for (const st of stalledChildren) {
            const nextRole = st.agentRole === 'developer' ? 'researcher' : 'developer';
            const r = this.reassignWork(st.workId, {
                nextAgentRole: nextRole,
                nextStrategy: 'adaptive_verified',
                reason: st.error || 'parallel_wave_stall_detected'
            });
            reassignments.push({ workId: st.workId, ...r });
        }

        const cancelled = [];
        for (const cid of cancelObsoleteIds) {
            const c = this.cancelObsoleteWork(cid, 'superseded_by_converged_wave');
            if (c.cancelled) cancelled.push(...c.cancelledIds);
        }

        const audit = outputs.length > 0
            ? this.auditSubagentOutputs(parentWorkId, outputs)
            : { workId: parentWorkId, auditedWorkers: 0, failedWorkers: [], hasConflicts: false, conflicts: [], recommendation: 'NO_OUTPUTS' };

        return {
            parentWorkId,
            stalledChildrenCount: stalledChildren.length,
            reassignments,
            cancelledIds: cancelled,
            audit
        };
    }

    /**
     * Explicitly separate Process Manager != Agent Manager != Task Manager responsibilities (Phase 6).
     * Process restarts alone NEVER count as autonomous task resumption without verified checkpoint state.
     */
    getLayeredManagerStatus({ processManager = null } = {}) {
        const list = Object.values(this._readLedger());
        const counts = {};
        for (const st of Object.values(WORK_STATES)) counts[st] = 0;
        for (const w of list) counts[w.status] = (counts[w.status] || 0) + 1;

        const runningProcesses = processManager && typeof processManager.listTasks === 'function'
            ? processManager.listTasks()
            : [];

        const agentHealth = {};
        for (const w of list) {
            const role = w.agentRole || 'developer';
            if (!agentHealth[role]) agentHealth[role] = { assigned: 0, running: 0, stalled: 0, reassigned: 0, failed: 0 };
            agentHealth[role].assigned++;
            if (w.status === WORK_STATES.RUNNING) agentHealth[role].running++;
            if (w.status === WORK_STATES.STALLED) agentHealth[role].stalled++;
            if (w.status === WORK_STATES.REASSIGNED) agentHealth[role].reassigned++;
            if (w.status === WORK_STATES.FAILED) agentHealth[role].failed++;
        }

        const resumableWithCheckpoint = list.filter(w =>
            (w.status === WORK_STATES.STALLED || w.interruptedByRestart) && w.hasCheckpoint
        );
        const budgetExceededTasks = list.filter(w => Boolean(w.budget?.exceeded));

        return {
            separationInvariant: 'ProcessManager != AgentManager != TaskManager',
            processManager: {
                scope: 'OS subprocess & daemon PID lifecycle (restart != work resume)',
                pid: process.pid,
                activeBackgroundProcesses: Array.isArray(runningProcesses) ? runningProcesses.length : 0
            },
            agentManager: {
                scope: 'Agent health, stall detection, reassignment & worker conflict arbitration',
                byRole: agentHealth,
                stalledAgentsCount: list.filter(w => w.status === WORK_STATES.STALLED).length,
                conflictedCount: list.filter(w => w.status === WORK_STATES.CONFLICTED).length
            },
            taskManager: {
                scope: 'Long-horizon task goals, checkpoints, budgets, resumption & verified completion',
                totalWorks: list.length,
                counts,
                resumableWithCheckpointCount: resumableWithCheckpoint.length,
                budgetExceededCount: budgetExceededTasks.length
            }
        };
    }

    getSummary() {
        const list = Object.values(this._readLedger());
        const counts = {};
        for (const st of Object.values(WORK_STATES)) counts[st] = 0;
        for (const w of list) counts[w.status] = (counts[w.status] || 0) + 1;
        return {
            totalWorks: list.length,
            counts,
            stalledWorks: list.filter(w => w.status === WORK_STATES.STALLED || w.status === WORK_STATES.CONFLICTED).slice(0, 10)
        };
    }
}

module.exports = {
    AgentWorkManager,
    WORK_STATES,
    TERMINAL_WORK_STATES
};
