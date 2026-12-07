/**
 * sdk/cyber-agent-sdk.js
 * Zero-dependency Node.js Client SDK for Cyber Agent Pro Commercial Platform APIs.
 * Supports:
 *  - Versioned synchronous execution (/api/v2/execute)
 *  - Durable background jobs (/api/v2/jobs/*) + HITL approve/cancel
 *  - Live Server-Sent Events streaming (/api/v2/jobs/:jobId/stream)
 *  - HMAC-SHA256 signed Webhooks (/api/v2/webhooks/:hookId)
 *  - Protocol Interoperability (/api/v2/interop/:protocol)
 *  - Skill Engine & Observability traces/feedback/failure clusters
 */

const crypto = require('crypto');

class CyberAgentClient {
    constructor({
        baseUrl = 'http://127.0.0.1:3000',
        apiKey = null,
        agentSecretKey = null,
        tenantId = 'default',
        timeoutMs = 120000
    } = {}) {
        this.baseUrl = String(baseUrl).replace(/\/+$/, '');
        this.apiKey = apiKey;
        this.agentSecretKey = agentSecretKey;
        this.tenantId = tenantId;
        this.timeoutMs = timeoutMs;
    }

    _headers(extra = {}) {
        const h = {
            'Content-Type': 'application/json',
            'x-tenant-id': this.tenantId,
            ...extra
        };
        if (this.apiKey) h['x-api-key'] = this.apiKey;
        if (this.agentSecretKey) h['x-agent-key'] = this.agentSecretKey;
        return h;
    }

    async _request(method, endpoint, body = null, extraHeaders = {}) {
        const url = `${this.baseUrl}${endpoint}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`SDK timeout after ${this.timeoutMs}ms`)), this.timeoutMs);
        try {
            const resp = await fetch(url, {
                method,
                headers: this._headers(extraHeaders),
                body: body !== null ? JSON.stringify(body) : undefined,
                signal: controller.signal
            });
            const text = await resp.text();
            let parsed;
            try { parsed = JSON.parse(text); } catch (_) { parsed = { raw: text }; }
            if (!resp.ok) {
                const err = new Error(parsed?.error || `HTTP ${resp.status} on ${method} ${endpoint}`);
                err.status = resp.status;
                err.body = parsed;
                throw err;
            }
            return parsed;
        } finally {
            clearTimeout(timer);
        }
    }

    // Core synchronous execution
    async execute(task, options = {}) {
        return this._request('POST', '/api/v2/execute', { task, ...options });
    }

    // Durable Jobs API
    async submitJob({ task, context = {}, maxRetries = 2, timeoutMs = 180000, requiresApproval = false, metadata = {} }) {
        return this._request('POST', '/api/v2/jobs', {
            task, tenantId: this.tenantId, context, maxRetries, timeoutMs, requiresApproval, metadata
        });
    }

    async getJob(jobId) {
        return this._request('GET', `/api/v2/jobs/${encodeURIComponent(jobId)}`);
    }

    async listJobs({ status = null, limit = 50 } = {}) {
        const q = new URLSearchParams({ tenantId: this.tenantId, limit: String(limit) });
        if (status) q.set('status', status);
        return this._request('GET', `/api/v2/jobs?${q.toString()}`);
    }

    async approveJob(jobId, { approver = 'sdk_operator', note = 'Approved via SDK' } = {}) {
        return this._request('POST', `/api/v2/jobs/${encodeURIComponent(jobId)}/approve`, { approver, note });
    }

    async rejectJob(jobId, { approver = 'sdk_operator', reason = 'Rejected via SDK' } = {}) {
        return this._request('POST', `/api/v2/jobs/${encodeURIComponent(jobId)}/reject`, { approver, reason });
    }

    async cancelJob(jobId, reason = 'Cancelled via SDK') {
        return this._request('POST', `/api/v2/jobs/${encodeURIComponent(jobId)}/cancel`, { reason });
    }

    async streamJobEvents(jobId, onEvent, { timeoutMs = 30000 } = {}) {
        const url = `${this.baseUrl}/api/v2/jobs/${encodeURIComponent(jobId)}/stream`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const events = [];
        try {
            const resp = await fetch(url, {
                method: 'GET',
                headers: this._headers({ Accept: 'text/event-stream' }),
                signal: controller.signal
            });
            if (!resp.ok) throw new Error(`SSE stream failed with HTTP ${resp.status}`);
            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const parts = buffer.split('\n\n');
                buffer = parts.pop() || '';
                for (const block of parts) {
                    const dataLine = block.split('\n').find(l => l.startsWith('data:'));
                    if (dataLine) {
                        try {
                            const evt = JSON.parse(dataLine.slice(5).trim());
                            events.push(evt);
                            if (typeof onEvent === 'function') onEvent(evt);
                            if (['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(evt.status || evt.state || evt.to)) {
                                try { await reader.cancel(); } catch (_) {}
                                controller.abort();
                                return events;
                            }
                        } catch (_) {}
                    }
                }
            }
        } catch (err) {
            if (err?.name !== 'AbortError') throw err;
        } finally {
            clearTimeout(timer);
        }
        return events;
    }

    // HMAC-SHA256 Signed Webhook Trigger
    async triggerWebhook(hookId, payload, secret) {
        const sig = secret
            ? crypto.createHmac('sha256', secret).update(JSON.stringify(payload || {})).digest('hex')
            : '';
        return this._request('POST', `/api/v2/webhooks/${encodeURIComponent(hookId)}`, payload || {}, {
            'x-cyber-signature': sig
        });
    }

    // Interoperability
    async getAgentCard() {
        return this._request('GET', '/api/v2/interop/agent-card');
    }

    async invokeInterop(protocol, payload) {
        return this._request('POST', `/api/v2/interop/${encodeURIComponent(protocol)}`, payload);
    }

    // Skills
    async listSkills(includeAll = false) {
        return this._request('GET', `/api/skills?all=${includeAll ? 'true' : 'false'}`);
    }

    async routeSkills(task, context = {}) {
        return this._request('POST', '/api/skills/route', { task, context });
    }

    // Observability
    async listTraces({ limit = 50 } = {}) {
        return this._request('GET', `/api/observability/traces?tenantId=${encodeURIComponent(this.tenantId)}&limit=${limit}`);
    }

    async getTraceTree(traceId) {
        return this._request('GET', `/api/observability/traces/${encodeURIComponent(traceId)}?tenantId=${encodeURIComponent(this.tenantId)}`);
    }

    async submitFeedback({ traceId, runId, rating, accepted, comment = '' }) {
        return this._request('POST', '/api/observability/feedback', { traceId, runId, rating, accepted, comment });
    }

    async getFailureClusters() {
        return this._request('GET', `/api/observability/failure-clusters?tenantId=${encodeURIComponent(this.tenantId)}`);
    }
}

module.exports = { CyberAgentClient };
