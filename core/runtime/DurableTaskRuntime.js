/**
 * core/runtime/DurableTaskRuntime.js
 * Production-Grade Durable Agent Execution Runtime (inspired by LangGraph, OpenHands & OpenAI Agents SDK):
 *  - Exact 8 lifecycle states: QUEUED -> RUNNING -> WAITING_FOR_APPROVAL -> RETRYING -> COMPLETED | FAILED | CANCELLED | TIMED_OUT
 *  - Atomic transactional JSON persistence with full state transition ledger (never loses unfinished jobs on process restart)
 *  - Startup crash recovery (`recoverUnfinishedJobs`)
 *  - Real-time EventEmitter streaming (powers SSE `/api/v2/jobs/:jobId/stream`)
 *  - Human-in-the-Loop approval suspend & resume (`approveJob` / `rejectJob`)
 *  - Cooperative cancellation (`cancelJob`), bounded retries, recurring schedules & signed Webhook triggers
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { atomicWriteJson, readJsonSafe } = require('../harness/HarnessLifecycle');

const JOB_LIFECYCLE_STATES = Object.freeze({
    QUEUED: 'QUEUED',
    RUNNING: 'RUNNING',
    WAITING_FOR_APPROVAL: 'WAITING_FOR_APPROVAL',
    RETRYING: 'RETRYING',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED',
    CANCELLED: 'CANCELLED',
    TIMED_OUT: 'TIMED_OUT'
});

const TERMINAL_LIFECYCLE_STATES = new Set([
    JOB_LIFECYCLE_STATES.COMPLETED,
    JOB_LIFECYCLE_STATES.FAILED,
    JOB_LIFECYCLE_STATES.CANCELLED,
    JOB_LIFECYCLE_STATES.TIMED_OUT
]);

const ALLOWED_JOB_TRANSITIONS = Object.freeze({
    QUEUED: ['RUNNING', 'CANCELLED', 'FAILED'],
    RUNNING: ['WAITING_FOR_APPROVAL', 'RETRYING', 'COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'],
    WAITING_FOR_APPROVAL: ['RUNNING', 'CANCELLED', 'FAILED', 'TIMED_OUT'],
    RETRYING: ['RUNNING', 'FAILED', 'CANCELLED', 'TIMED_OUT'],
    COMPLETED: [],
    FAILED: ['QUEUED'], // explicit manual retry
    CANCELLED: [],
    TIMED_OUT: ['QUEUED']
});

class DurableTaskRuntime extends EventEmitter {
    /**
     * @param {string} baseDir
     * @param {object} [options]
     */
    constructor(baseDir = process.cwd(), options = {}) {
        super();
        this.baseDir = path.resolve(baseDir);
        this.storeDir = path.resolve(options.storeDir || path.join(this.baseDir, 'memory', 'durable_runtime'));
        this.jobsPath = path.join(this.storeDir, 'jobs.json');
        this.webhooksPath = path.join(this.storeDir, 'webhooks.json');
        this.schedulesPath = path.join(this.storeDir, 'schedules.json');
        this.maxConcurrency = Math.max(1, Number(options.maxConcurrency || 4));
        this.defaultMaxRetries = Math.max(0, Number(options.defaultMaxRetries ?? 1));
        this.defaultTimeoutMs = Number(options.defaultTimeoutMs || 180000);
        this.activeControllers = new Map();
        this.activeCount = 0;
        this.executorFn = typeof options.executor === 'function' ? options.executor : null;

        fs.mkdirSync(this.storeDir, { recursive: true });
    }

    setExecutor(fn) {
        if (typeof fn !== 'function') throw new Error('DurableTaskRuntime executor must be a function');
        this.executorFn = fn;
    }

    _readJobs() {
        const d = readJsonSafe(this.jobsPath, { jobs: {} });
        return (d && typeof d.jobs === 'object' && d.jobs) ? d.jobs : {};
    }

    _writeJobs(jobs) {
        atomicWriteJson(this.jobsPath, { updatedAt: new Date().toISOString(), jobs });
    }

    _emitJobEvent(jobId, eventType, payload = {}) {
        const evt = { jobId, eventType, timestamp: new Date().toISOString(), ...payload };
        this.emit('job_event', evt);
        this.emit(`job:${jobId}`, evt);
        return evt;
    }

    /**
     * Transactional state transition enforcing exact 8-state machine & recording audit history.
     */
    transitionJob(jobId, nextState, { reason = '', patch = {} } = {}) {
        if (!JOB_LIFECYCLE_STATES[nextState]) {
            throw new Error(`Invalid durable job state: ${nextState}`);
        }
        const jobs = this._readJobs();
        const job = jobs[jobId];
        if (!job) throw new Error(`Durable job not found: ${jobId}`);

        const allowed = ALLOWED_JOB_TRANSITIONS[job.status] || [];
        if (job.status !== nextState && !allowed.includes(nextState)) {
            throw new Error(`Forbidden durable job transition ${job.status} -> ${nextState} for [${jobId}]`);
        }

        const prevState = job.status;
        const now = new Date().toISOString();
        job.status = nextState;
        job.updatedAt = now;
        Object.assign(job, patch);
        job.stateTransitions = [
            ...(job.stateTransitions || []),
            { from: prevState, to: nextState, at: now, reason: reason || `${prevState}->${nextState}` }
        ];
        jobs[jobId] = job;
        this._writeJobs(jobs);
        this._emitJobEvent(jobId, 'state_transition', { from: prevState, to: nextState, status: nextState, reason });
        return job;
    }

    /**
     * Submit a durable job (persisted atomically as QUEUED before execution starts).
     */
    submitJob({
        jobId = null,
        sessionId = null,
        tenantId = 'default',
        userId = 'system',
        task,
        context = {},
        metadata = {},
        requiresApproval = false,
        maxRetries = null,
        timeoutMs = null,
        autoStart = true
    } = {}) {
        const id = jobId || `job_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const now = new Date().toISOString();
        const jobs = this._readJobs();
        const initialStatus = requiresApproval ? JOB_LIFECYCLE_STATES.WAITING_FOR_APPROVAL : JOB_LIFECYCLE_STATES.QUEUED;
        const record = {
            jobId: id,
            sessionId: sessionId || `sess_${id}`,
            tenantId,
            userId,
            task: String(task || ''),
            context: { ...context },
            metadata: { ...metadata },
            status: initialStatus,
            retryCount: 0,
            maxRetries: maxRetries !== null ? Number(maxRetries) : this.defaultMaxRetries,
            timeoutMs: Number(timeoutMs || this.defaultTimeoutMs),
            checkpoints: [],
            pendingApproval: requiresApproval ? { reason: 'Requires explicit human approval prior to execution', requestedAt: now } : null,
            result: null,
            error: null,
            createdAt: now,
            updatedAt: now,
            stateTransitions: [{ from: null, to: initialStatus, at: now, reason: requiresApproval ? 'Job submitted awaiting HITL approval' : 'Job submitted' }]
        };
        jobs[id] = record;
        this._writeJobs(jobs);
        this._emitJobEvent(id, requiresApproval ? 'waiting_for_approval' : 'queued', { status: initialStatus, tenantId, sessionId: record.sessionId });

        if (!requiresApproval && autoStart && this.executorFn) {
            this._drainQueue();
        }
        return record;
    }

    getJob(jobId) {
        return this._readJobs()[jobId] || null;
    }

    listJobs({ tenantId = null, status = null, limit = 50 } = {}) {
        return Object.values(this._readJobs())
            .filter(j => (!tenantId || j.tenantId === tenantId) && (!status || j.status === status))
            .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
            .slice(0, limit);
    }

    saveCheckpoint(jobId, stage, payload = {}) {
        const jobs = this._readJobs();
        const job = jobs[jobId];
        if (!job) return null;
        const cp = { stage, at: new Date().toISOString(), payload };
        job.checkpoints = [...(job.checkpoints || []), cp].slice(-30);
        job.updatedAt = cp.at;
        jobs[jobId] = job;
        this._writeJobs(jobs);
        this._emitJobEvent(jobId, 'checkpoint', { stage });
        return cp;
    }

    /**
     * Crash / Process Restart Recovery:
     * Reconciles any jobs left in RUNNING or RETRYING when a previous process died,
     * preserving checkpoints and re-queuing them cleanly so no unfinished work is silently lost.
     */
    recoverUnfinishedJobs({ autoResume = false } = {}) {
        const jobs = this._readJobs();
        const recovered = [];
        const now = new Date().toISOString();
        let mutated = false;

        for (const job of Object.values(jobs)) {
            if (job.status === JOB_LIFECYCLE_STATES.RUNNING || job.status === JOB_LIFECYCLE_STATES.RETRYING) {
                const prev = job.status;
                job.status = JOB_LIFECYCLE_STATES.QUEUED;
                job.recoveredFromCrash = true;
                job.updatedAt = now;
                job.stateTransitions = [
                    ...(job.stateTransitions || []),
                    { from: prev, to: JOB_LIFECYCLE_STATES.QUEUED, at: now, reason: 'Recovered unfinished job after process restart' }
                ];
                recovered.push(job.jobId);
                mutated = true;
            }
        }
        if (mutated) this._writeJobs(jobs);
        if (autoResume && recovered.length > 0 && this.executorFn) {
            this._drainQueue();
        }
        return { recoveredCount: recovered.length, recoveredJobIds: recovered };
    }

    /**
     * Human-in-the-Loop Approval / Rejection for WAITING_FOR_APPROVAL jobs.
     */
    async approveJob(jobId, { approver = 'human_operator', note = 'Approved' } = {}) {
        const job = this.getJob(jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (job.status !== JOB_LIFECYCLE_STATES.WAITING_FOR_APPROVAL) {
            throw new Error(`Job [${jobId}] is not waiting for approval (status=${job.status})`);
        }
        this.transitionJob(jobId, JOB_LIFECYCLE_STATES.RUNNING, {
            reason: `Approved by ${approver}: ${note}`,
            patch: {
                pendingApproval: null,
                context: { ...job.context, userApproved: true, approvedBy: approver }
            }
        });
        if (this.executorFn) {
            return this._runJobInternal(jobId);
        }
        return this.getJob(jobId);
    }

    rejectJob(jobId, { approver = 'human_operator', reason = 'Rejected by human reviewer' } = {}) {
        const job = this.getJob(jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        return this.transitionJob(jobId, JOB_LIFECYCLE_STATES.CANCELLED, {
            reason: `Rejected by ${approver}: ${reason}`,
            patch: { pendingApproval: null, error: reason }
        });
    }

    cancelJob(jobId, reason = 'Cancelled by caller') {
        const job = this.getJob(jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (TERMINAL_LIFECYCLE_STATES.has(job.status)) return job;
        const ctrl = this.activeControllers.get(jobId);
        if (ctrl) {
            try { ctrl.abort(new Error(reason)); } catch (_) {}
        }
        return this.transitionJob(jobId, JOB_LIFECYCLE_STATES.CANCELLED, { reason, patch: { error: reason } });
    }

    _drainQueue() {
        if (!this.executorFn) return;
        const queued = this.listJobs({ status: JOB_LIFECYCLE_STATES.QUEUED, limit: 20 });
        for (const job of queued) {
            if (this.activeCount >= this.maxConcurrency) break;
            this.transitionJob(job.jobId, JOB_LIFECYCLE_STATES.RUNNING, { reason: 'Worker picked up queued job' });
            this._runJobInternal(job.jobId).catch(() => {});
        }
    }

    async _runJobInternal(jobId) {
        const job = this.getJob(jobId);
        if (!job || job.status !== JOB_LIFECYCLE_STATES.RUNNING) return job;

        this.activeCount++;
        const controller = new AbortController();
        this.activeControllers.set(jobId, controller);
        let timer = null;

        try {
            this.saveCheckpoint(jobId, 'execution_started', { attempt: job.retryCount + 1 });
            const execPromise = Promise.resolve(this.executorFn(job, {
                signal: controller.signal,
                checkpoint: (stage, data) => this.saveCheckpoint(jobId, stage, data),
                emitProgress: (msg, data) => this._emitJobEvent(jobId, 'progress', { message: msg, ...data })
            }));
            const timeoutPromise = new Promise((_, rej) => {
                timer = setTimeout(() => {
                    try { controller.abort(new Error('TIMED_OUT')); } catch (_) {}
                    const err = new Error(`Durable job timed out after ${job.timeoutMs}ms`);
                    err.code = 'TIMED_OUT';
                    rej(err);
                }, job.timeoutMs);
            });

            const res = await Promise.race([execPromise, timeoutPromise]);
            if (timer) clearTimeout(timer);

            const cur = this.getJob(jobId);
            if (!cur || cur.status === JOB_LIFECYCLE_STATES.CANCELLED) return cur;

            if (res?.waitingApproval || res?.status === 'WAITING_APPROVAL' || res?.status === 'WAITING_FOR_APPROVAL') {
                return this.transitionJob(jobId, JOB_LIFECYCLE_STATES.WAITING_FOR_APPROVAL, {
                    reason: res?.approvalRequest?.reason || 'Requires human approval',
                    patch: { pendingApproval: res?.approvalRequest || { reason: 'High-impact action requires approval' } }
                });
            }

            if (res?.success === false) {
                throw new Error(res?.error || 'Execution returned success=false');
            }

            this.saveCheckpoint(jobId, 'execution_completed', { hasResult: Boolean(res?.result) });
            return this.transitionJob(jobId, JOB_LIFECYCLE_STATES.COMPLETED, {
                reason: 'Task completed and verified',
                patch: { result: res, error: null }
            });
        } catch (err) {
            if (timer) clearTimeout(timer);
            const cur = this.getJob(jobId);
            if (!cur || cur.status === JOB_LIFECYCLE_STATES.CANCELLED) return cur;

            if (err?.code === 'TIMED_OUT') {
                return this.transitionJob(jobId, JOB_LIFECYCLE_STATES.TIMED_OUT, {
                    reason: err.message,
                    patch: { error: err.message }
                });
            }

            if ((cur.retryCount || 0) < (cur.maxRetries || 0)) {
                this.transitionJob(jobId, JOB_LIFECYCLE_STATES.RETRYING, {
                    reason: `Retry ${cur.retryCount + 1}/${cur.maxRetries}: ${err.message}`,
                    patch: { retryCount: (cur.retryCount || 0) + 1, error: err.message }
                });
                this.transitionJob(jobId, JOB_LIFECYCLE_STATES.RUNNING, { reason: 'Executing retry attempt' });
                this.activeControllers.delete(jobId);
                this.activeCount = Math.max(0, this.activeCount - 1);
                return this._runJobInternal(jobId);
            }

            return this.transitionJob(jobId, JOB_LIFECYCLE_STATES.FAILED, {
                reason: err.message,
                patch: { error: err.message }
            });
        } finally {
            this.activeControllers.delete(jobId);
            this.activeCount = Math.max(0, this.activeCount - 1);
            this._drainQueue();
        }
    }

    /**
     * Wait for a job to reach any terminal state or WAITING_FOR_APPROVAL (for SDK/tests/benchmarks).
     */
    async waitForJob(jobId, { pollMs = 50, timeoutMs = 60000 } = {}) {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
            const j = this.getJob(jobId);
            if (!j) throw new Error(`Job not found: ${jobId}`);
            if (TERMINAL_LIFECYCLE_STATES.has(j.status) || j.status === JOB_LIFECYCLE_STATES.WAITING_FOR_APPROVAL) {
                return j;
            }
            await new Promise(r => setTimeout(r, pollMs));
        }
        return this.getJob(jobId);
    }

    // --- Webhook Triggers (HMAC-SHA256 verified) ---
    registerWebhook({ hookId, tenantId = 'default', secret, taskTemplate = '{{payload}}', context = {} } = {}) {
        if (!hookId || !secret) throw new Error('registerWebhook requires hookId and secret');
        const store = readJsonSafe(this.webhooksPath, { hooks: {} });
        const hooks = store?.hooks || {};
        hooks[hookId] = { hookId, tenantId, secretHash: crypto.createHash('sha256').update(secret).digest('hex'), secret, taskTemplate, context, createdAt: new Date().toISOString() };
        atomicWriteJson(this.webhooksPath, { updatedAt: new Date().toISOString(), hooks });
        return { hookId, tenantId, createdAt: hooks[hookId].createdAt };
    }

    triggerWebhook(hookId, { payload = {}, signature = null, autoStart = true } = {}) {
        const hooks = readJsonSafe(this.webhooksPath, { hooks: {} })?.hooks || {};
        const hook = hooks[hookId];
        if (!hook) throw new Error(`Webhook not found: ${hookId}`);
        const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
        const expectedSig = crypto.createHmac('sha256', hook.secret).update(rawBody).digest('hex');
        if (!signature || signature !== expectedSig) {
            throw new Error(`Invalid webhook HMAC signature for [${hookId}]`);
        }
        let taskText = String(hook.taskTemplate || '{{payload}}').replace(/\{\{payload\}\}/g, rawBody.slice(0, 4000));
        if (payload && typeof payload === 'object') {
            taskText = taskText.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (match, field) => {
                const val = payload[field];
                return val !== undefined && val !== null ? String(val) : match;
            });
        }
        return this.submitJob({
            tenantId: hook.tenantId,
            userId: `webhook:${hookId}`,
            task: taskText,
            context: { ...hook.context, webhookId: hookId, webhookPayload: payload },
            autoStart
        });
    }

    // --- Scheduled Tasks Metadata Registry ---
    registerSchedule({ scheduleId, tenantId = 'default', cronExpression, task, context = {} } = {}) {
        if (!scheduleId || !cronExpression || !task) throw new Error('registerSchedule requires scheduleId, cronExpression, and task');
        const store = readJsonSafe(this.schedulesPath, { schedules: {} });
        const schedules = store?.schedules || {};
        schedules[scheduleId] = { scheduleId, tenantId, cronExpression, task, context, enabled: true, createdAt: new Date().toISOString(), lastTriggeredAt: null };
        atomicWriteJson(this.schedulesPath, { updatedAt: new Date().toISOString(), schedules });
        return schedules[scheduleId];
    }

    triggerScheduleNow(scheduleId, { autoStart = true } = {}) {
        const store = readJsonSafe(this.schedulesPath, { schedules: {} });
        const schedules = store?.schedules || {};
        const sched = schedules[scheduleId];
        if (!sched || !sched.enabled) throw new Error(`Active schedule not found: ${scheduleId}`);
        sched.lastTriggeredAt = new Date().toISOString();
        atomicWriteJson(this.schedulesPath, { updatedAt: sched.lastTriggeredAt, schedules });
        return this.submitJob({
            tenantId: sched.tenantId,
            userId: `schedule:${scheduleId}`,
            task: sched.task,
            context: { ...sched.context, scheduleId },
            autoStart
        });
    }
}

module.exports = {
    DurableTaskRuntime,
    JOB_LIFECYCLE_STATES,
    TERMINAL_LIFECYCLE_STATES,
    ALLOWED_JOB_TRANSITIONS
};
