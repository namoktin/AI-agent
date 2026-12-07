/**
 * core/enterprise/EnterpriseGovernance.js
 * Commercial Multi-Tenant Enterprise Governance Layer:
 *  - Multi-Tenant Isolation (hard tenant boundary)
 *  - RBAC (admin, developer, operator, viewer)
 *  - Salted SHA-256 API Key Issuance, Verification & Revocation (never persists plaintext keys)
 *  - Strictly Separated Memory Scopes:
 *      1. personal       (isolated per tenantId + userId)
 *      2. organization   (isolated per tenantId)
 *      3. shared_skill   (only public_verified skills cross tenant boundaries)
 *      4. task_context   (isolated per tenantId + taskId)
 *  - Per-Tenant Quotas & Billing Metering
 *  - Immutable JSONL Security Audit Trail
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MEMORY_SCOPES = Object.freeze({
    PERSONAL: 'personal',
    ORGANIZATION: 'organization',
    SHARED_SKILL: 'shared_skill',
    TASK_CONTEXT: 'task_context'
});

const RBAC_ROLES = Object.freeze({
    admin: Object.freeze([
        'jobs:submit', 'jobs:read', 'jobs:approve', 'jobs:cancel',
        'skills:read', 'skills:create', 'skills:activate',
        'memory:read_personal', 'memory:write_personal',
        'memory:read_org', 'memory:write_org', 'memory:read_shared', 'memory:write_shared',
        'observability:read', 'observability:evaluate',
        'developer:execute', 'billing:read', 'admin:manage_keys', 'admin:manage_tenants'
    ]),
    developer: Object.freeze([
        'jobs:submit', 'jobs:read', 'jobs:cancel',
        'skills:read', 'skills:create',
        'memory:read_personal', 'memory:write_personal',
        'memory:read_org', 'memory:write_org', 'memory:read_shared',
        'observability:read', 'observability:evaluate',
        'developer:execute'
    ]),
    operator: Object.freeze([
        'jobs:submit', 'jobs:read', 'jobs:approve', 'jobs:cancel',
        'skills:read',
        'memory:read_personal', 'memory:write_personal',
        'memory:read_org', 'memory:read_shared',
        'observability:read', 'billing:read'
    ]),
    viewer: Object.freeze([
        'jobs:read',
        'skills:read',
        'memory:read_personal', 'memory:read_shared',
        'observability:read'
    ])
});

function ensureDir(dirPath) {
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function readJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
        return fallback;
    }
}

function atomicWriteJson(filePath, payload) {
    ensureDir(path.dirname(filePath));
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
}

function hashSecret(secret, salt) {
    return crypto.createHash('sha256').update(`${salt}:${secret}`).digest('hex');
}

class EnterpriseGovernance {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = baseDir;
        this.storeDir = options.storeDir || path.join(baseDir, 'memory', 'enterprise');
        ensureDir(this.storeDir);
        this.tenantsPath = path.join(this.storeDir, 'tenants.json');
        this.apiKeysPath = path.join(this.storeDir, 'api_keys.json');
        this.scopedMemoryPath = path.join(this.storeDir, 'scoped_memory.json');
        this.billingPath = path.join(this.storeDir, 'billing_usage.json');
        this.auditLogPath = path.join(this.storeDir, 'security_audit.jsonl');

        // Ensure default tenant exists
        const existing = this._readTenants();
        if (!existing.default) {
            this.createTenant({
                tenantId: 'default',
                name: 'Default Local Workspace',
                plan: 'enterprise',
                quotas: { maxRequestsPerDay: 5000, maxTokensPerDay: 10000000, maxCostUsdPerDay: 100 }
            });
        }
    }

    _readTenants() {
        return readJson(this.tenantsPath, { tenants: {} }).tenants || {};
    }

    _writeTenants(tenants) {
        atomicWriteJson(this.tenantsPath, { updatedAt: new Date().toISOString(), tenants });
    }

    _readKeys() {
        return readJson(this.apiKeysPath, { keys: {} }).keys || {};
    }

    _writeKeys(keys) {
        atomicWriteJson(this.apiKeysPath, { updatedAt: new Date().toISOString(), keys });
    }

    _readScopedMemory() {
        return readJson(this.scopedMemoryPath, { entries: [] }).entries || [];
    }

    _writeScopedMemory(entries) {
        atomicWriteJson(this.scopedMemoryPath, { updatedAt: new Date().toISOString(), entries });
    }

    _readBilling() {
        return readJson(this.billingPath, { usageByTenantDay: {} }).usageByTenantDay || {};
    }

    _writeBilling(usageByTenantDay) {
        atomicWriteJson(this.billingPath, { updatedAt: new Date().toISOString(), usageByTenantDay });
    }

    appendAudit(eventType, details = {}) {
        try {
            ensureDir(this.storeDir);
            const entry = { at: new Date().toISOString(), eventType, ...details };
            fs.appendFileSync(this.auditLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
            return entry;
        } catch (_) {
            return null;
        }
    }

    readAuditLogs(limit = 50, { tenantId = null } = {}) {
        try {
            if (!fs.existsSync(this.auditLogPath)) return [];
            const lines = fs.readFileSync(this.auditLogPath, 'utf8').trim().split('\n').filter(Boolean);
            let parsed = lines.map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
            if (tenantId) parsed = parsed.filter(e => e.tenantId === tenantId);
            return parsed.slice(-limit);
        } catch (_) {
            return [];
        }
    }

    // =========================================================================
    // MULTI-TENANT REGISTRY
    // =========================================================================
    createTenant({ tenantId, name, plan = 'pro', quotas = {} }) {
        if (!tenantId || !/^[a-zA-Z0-9_-]{2,48}$/.test(String(tenantId))) {
            throw new Error('Invalid tenantId (must match ^[a-zA-Z0-9_-]{2,48}$)');
        }
        const tenants = this._readTenants();
        const record = {
            tenantId: String(tenantId),
            name: String(name || tenantId),
            plan,
            active: true,
            quotas: {
                maxRequestsPerDay: Number(quotas.maxRequestsPerDay || 1000),
                maxTokensPerDay: Number(quotas.maxTokensPerDay || 2000000),
                maxCostUsdPerDay: Number(quotas.maxCostUsdPerDay || 25)
            },
            createdAt: new Date().toISOString()
        };
        tenants[record.tenantId] = record;
        this._writeTenants(tenants);
        this.appendAudit('TENANT_CREATED', { tenantId: record.tenantId, plan });
        return record;
    }

    getTenant(tenantId) {
        return this._readTenants()[tenantId] || null;
    }

    listTenants() {
        return Object.values(this._readTenants());
    }

    // =========================================================================
    // API KEY LIFECYCLE & RBAC
    // =========================================================================
    issueApiKey({ tenantId = 'default', userId = 'user', role = 'developer', label = 'default-key' } = {}) {
        if (!this.getTenant(tenantId)) throw new Error(`Unknown tenant: ${tenantId}`);
        if (!RBAC_ROLES[role]) throw new Error(`Invalid RBAC role: ${role}`);

        const keyId = `ck_${crypto.randomBytes(6).toString('hex')}`;
        const rawSecret = `cyber_live_${keyId}_${crypto.randomBytes(18).toString('hex')}`;
        const salt = crypto.randomBytes(12).toString('hex');
        const keyHash = hashSecret(rawSecret, salt);

        const keys = this._readKeys();
        keys[keyId] = {
            keyId,
            tenantId,
            userId,
            role,
            label,
            salt,
            keyHash,
            revoked: false,
            createdAt: new Date().toISOString(),
            revokedAt: null
        };
        this._writeKeys(keys);
        this.appendAudit('API_KEY_ISSUED', { tenantId, userId, role, keyId });

        return {
            keyId,
            apiKey: rawSecret, // Returned ONCE at issuance; never persisted in plaintext
            tenantId,
            userId,
            role
        };
    }

    authenticateApiKey(rawKey) {
        if (!rawKey || typeof rawKey !== 'string') {
            return { authenticated: false, reason: 'missing_api_key' };
        }
        const m = rawKey.match(/^cyber_live_(ck_[a-f0-9]+)_/);
        if (!m) {
            this.appendAudit('AUTH_FAILED', { reason: 'malformed_api_key' });
            return { authenticated: false, reason: 'malformed_api_key' };
        }
        const keyId = m[1];
        const record = this._readKeys()[keyId];
        if (!record) {
            this.appendAudit('AUTH_FAILED', { keyId, reason: 'unknown_key' });
            return { authenticated: false, reason: 'unknown_key' };
        }
        if (record.revoked) {
            this.appendAudit('AUTH_FAILED', { tenantId: record.tenantId, keyId, reason: 'key_revoked' });
            return { authenticated: false, reason: 'key_revoked' };
        }
        const computed = hashSecret(rawKey, record.salt);
        const match = crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(record.keyHash, 'hex'));
        if (!match) {
            this.appendAudit('AUTH_FAILED', { tenantId: record.tenantId, keyId, reason: 'invalid_secret' });
            return { authenticated: false, reason: 'invalid_secret' };
        }
        return {
            authenticated: true,
            principal: {
                keyId: record.keyId,
                tenantId: record.tenantId,
                userId: record.userId,
                role: record.role,
                permissions: [...(RBAC_ROLES[record.role] || [])]
            }
        };
    }

    revokeApiKey(keyId, { actor = 'admin' } = {}) {
        const keys = this._readKeys();
        if (!keys[keyId]) throw new Error(`API key not found: ${keyId}`);
        keys[keyId].revoked = true;
        keys[keyId].revokedAt = new Date().toISOString();
        this._writeKeys(keys);
        this.appendAudit('API_KEY_REVOKED', { tenantId: keys[keyId].tenantId, keyId, actor });
        return { keyId, revoked: true };
    }

    authorize(principal, requiredPermission, { targetTenantId = null } = {}) {
        if (!principal || !principal.role) {
            return { allowed: false, reason: 'missing_principal' };
        }
        if (targetTenantId && principal.tenantId !== targetTenantId) {
            this.appendAudit('CROSS_TENANT_ACCESS_BLOCKED', {
                actorTenantId: principal.tenantId,
                targetTenantId,
                userId: principal.userId,
                requiredPermission
            });
            return { allowed: false, reason: `cross_tenant_denied (${principal.tenantId} != ${targetTenantId})` };
        }
        const perms = RBAC_ROLES[principal.role] || [];
        if (!perms.includes(requiredPermission)) {
            this.appendAudit('RBAC_DENIED', {
                tenantId: principal.tenantId,
                userId: principal.userId,
                role: principal.role,
                requiredPermission
            });
            return { allowed: false, reason: `rbac_denied: role '${principal.role}' lacks '${requiredPermission}'` };
        }
        return { allowed: true };
    }

    // =========================================================================
    // STRICTLY SEPARATED 4-SCOPE MULTI-TENANT MEMORY
    // =========================================================================
    writeScopedMemory({
        tenantId,
        userId = 'system',
        scope = MEMORY_SCOPES.ORGANIZATION,
        taskId = null,
        key,
        value,
        verified = false,
        visibility = 'tenant_private'
    }) {
        if (!Object.values(MEMORY_SCOPES).includes(scope)) {
            throw new Error(`Invalid memory scope: ${scope}`);
        }
        if (!tenantId) throw new Error('tenantId is required for scoped memory write');
        if (scope === MEMORY_SCOPES.TASK_CONTEXT && !taskId) {
            throw new Error('taskId is required for task_context memory scope');
        }
        if (scope === MEMORY_SCOPES.SHARED_SKILL && visibility === 'public_verified' && !verified) {
            throw new Error('Only verified shared skills can be published with public_verified visibility');
        }
        const entries = this._readScopedMemory();
        const entry = {
            entryId: `mem_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            tenantId: String(tenantId),
            userId: String(userId),
            scope,
            taskId: taskId ? String(taskId) : null,
            key: String(key || ''),
            value,
            verified: Boolean(verified),
            visibility: scope === MEMORY_SCOPES.SHARED_SKILL ? visibility : 'tenant_private',
            createdAt: new Date().toISOString()
        };
        entries.push(entry);
        this._writeScopedMemory(entries);
        return entry;
    }

    readScopedMemory({ tenantId, userId = 'system', scope, taskId = null, key = null }) {
        if (!tenantId) throw new Error('tenantId is required for scoped memory read');
        if (!Object.values(MEMORY_SCOPES).includes(scope)) {
            throw new Error(`Invalid memory scope: ${scope}`);
        }
        const entries = this._readScopedMemory();
        return entries.filter(e => {
            if (e.scope !== scope) return false;
            if (key && e.key !== key) return false;
            if (scope === MEMORY_SCOPES.PERSONAL) {
                return e.tenantId === tenantId && e.userId === userId;
            }
            if (scope === MEMORY_SCOPES.ORGANIZATION) {
                return e.tenantId === tenantId;
            }
            if (scope === MEMORY_SCOPES.TASK_CONTEXT) {
                return e.tenantId === tenantId && taskId && e.taskId === String(taskId);
            }
            if (scope === MEMORY_SCOPES.SHARED_SKILL) {
                return e.tenantId === tenantId || (e.visibility === 'public_verified' && e.verified === true);
            }
            return false;
        });
    }

    // =========================================================================
    // QUOTAS & BILLING METERING
    // =========================================================================
    _dayKey(tenantId) {
        const day = new Date().toISOString().slice(0, 10);
        return `${tenantId}:${day}`;
    }

    checkQuota(tenantId, { projectedTokens = 0, projectedCostUsd = 0 } = {}) {
        const tenant = this.getTenant(tenantId);
        if (!tenant || !tenant.active) {
            return { allowed: false, reason: 'tenant_inactive_or_unknown' };
        }
        const usage = this._readBilling()[this._dayKey(tenantId)] || { requests: 0, totalTokens: 0, estimatedCostUsd: 0 };
        if (usage.requests + 1 > tenant.quotas.maxRequestsPerDay) {
            this.appendAudit('QUOTA_EXCEEDED', { tenantId, metric: 'requests', current: usage.requests, limit: tenant.quotas.maxRequestsPerDay });
            return { allowed: false, reason: 'daily_request_quota_exceeded', usage, quotas: tenant.quotas };
        }
        if (usage.totalTokens + projectedTokens > tenant.quotas.maxTokensPerDay) {
            this.appendAudit('QUOTA_EXCEEDED', { tenantId, metric: 'tokens', current: usage.totalTokens, limit: tenant.quotas.maxTokensPerDay });
            return { allowed: false, reason: 'daily_token_quota_exceeded', usage, quotas: tenant.quotas };
        }
        if (usage.estimatedCostUsd + projectedCostUsd > tenant.quotas.maxCostUsdPerDay) {
            this.appendAudit('QUOTA_EXCEEDED', { tenantId, metric: 'cost', current: usage.estimatedCostUsd, limit: tenant.quotas.maxCostUsdPerDay });
            return { allowed: false, reason: 'daily_cost_quota_exceeded', usage, quotas: tenant.quotas };
        }
        return { allowed: true, usage, quotas: tenant.quotas };
    }

    recordUsage(tenantId, { tokens = 0, estimatedCostUsd = 0, taskId = null, model = null } = {}) {
        const billing = this._readBilling();
        const k = this._dayKey(tenantId);
        const cur = billing[k] || {
            tenantId,
            day: k.split(':')[1],
            requests: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            lastTaskId: null,
            lastModel: null
        };
        cur.requests += 1;
        cur.totalTokens += Number(tokens || 0);
        cur.estimatedCostUsd = Number((cur.estimatedCostUsd + Number(estimatedCostUsd || 0)).toFixed(6));
        cur.lastTaskId = taskId || cur.lastTaskId;
        cur.lastModel = model || cur.lastModel;
        billing[k] = cur;
        this._writeBilling(billing);
        return cur;
    }

    getBillingSummary(tenantId) {
        const billing = this._readBilling();
        const days = Object.values(billing).filter(b => b.tenantId === tenantId);
        const totals = days.reduce((acc, d) => {
            acc.requests += d.requests;
            acc.totalTokens += d.totalTokens;
            acc.estimatedCostUsd = Number((acc.estimatedCostUsd + d.estimatedCostUsd).toFixed(6));
            return acc;
        }, { requests: 0, totalTokens: 0, estimatedCostUsd: 0 });
        return {
            tenantId,
            tenant: this.getTenant(tenantId),
            today: billing[this._dayKey(tenantId)] || { requests: 0, totalTokens: 0, estimatedCostUsd: 0 },
            totals,
            days
        };
    }
}

module.exports = {
    MEMORY_SCOPES,
    RBAC_ROLES,
    EnterpriseGovernance
};
