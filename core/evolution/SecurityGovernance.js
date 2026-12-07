/**
 * core/evolution/SecurityGovernance.js
 * Level 7 Safety, Least Privilege, Expanded High-Impact HITL & Append-Only Audit Trail:
 *  - Role-based Least Privilege tool permission checks
 *  - Expanded High-Impact HITL Actions (payments, external messaging, deletes, deployments, permission edits)
 *  - Secret Redaction & Append-Only Audit Log (memory/evolution/audit_logs.jsonl)
 *  - Explicit Autonomy Level Boundary Validator (Blocks Tier-4 core source code self-overwrite)
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROLE_TOOL_POLICIES = Object.freeze({
    director: {
        deny: new Set(['DELETE_FILE', 'WRITE_FILE', 'RUN_CMD', 'RUN_CODE', 'DEPLOY_SYSTEM', 'MODIFY_PERMISSIONS', 'PAYMENT'])
    },
    coordinator: {
        deny: new Set(['DELETE_FILE', 'DEPLOY_SYSTEM', 'MODIFY_PERMISSIONS', 'PAYMENT'])
    },
    researcher: {
        deny: new Set(['DELETE_FILE', 'RUN_CMD', 'DEPLOY_SYSTEM', 'MODIFY_PERMISSIONS', 'PAYMENT', 'CLEAN_OLD_OUTPUTS'])
    },
    critic: {
        deny: new Set(['DELETE_FILE', 'DEPLOY_SYSTEM', 'MODIFY_PERMISSIONS', 'PAYMENT', 'SEND_EMAIL'])
    },
    developer: {
        deny: new Set([]) // Full execution capability subject to HITL & path guards
    }
});

const HIGH_IMPACT_TOOLS = Object.freeze({
    PAYMENT: { riskLevel: 'CRITICAL', reason: 'Financial payment or billing transaction' },
    BILLING_TRANSFER: { riskLevel: 'CRITICAL', reason: 'External funds/credit transfer' },
    DEPLOY_SYSTEM: { riskLevel: 'CRITICAL', reason: 'Production deployment or infrastructure modification' },
    MODIFY_PERMISSIONS: { riskLevel: 'CRITICAL', reason: 'Access control or user permission modification' },
    CHANGE_ACCESS_CONTROL: { riskLevel: 'CRITICAL', reason: 'Security policy / ACL modification' },
    SEND_EMAIL: { riskLevel: 'HIGH', reason: 'External irreversible email delivery' },
    SEND_MAIL: { riskLevel: 'HIGH', reason: 'External irreversible email delivery' },
    DELETE_FILE: { riskLevel: 'HIGH', reason: 'Permanent filesystem deletion' },
    SUBMIT_FORM: { riskLevel: 'HIGH', reason: 'External web form submission' },
    BROWSER_SUBMIT: { riskLevel: 'HIGH', reason: 'Browser transaction/form submit action' },
    CLEAN_OLD_OUTPUTS: { riskLevel: 'MEDIUM', reason: 'Batch output directory cleanup' }
});

const MUTATION_TIERS = Object.freeze({
    TIER_1_KNOWLEDGE: 'knowledge_learning',
    TIER_2_STRATEGY: 'strategy_optimization',
    TIER_3_GOVERNED_CONFIG: 'governed_config_optimization',
    TIER_4_CORE_SOURCE: 'core_source_code_modification'
});

function redactSecrets(input) {
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') {
        return input
            .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
            .replace(/\bsk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
            .replace(/\bAQ\.Ab8[0-9A-Za-z._-]{12,}/g, '[REDACTED_TOKEN]')
            .replace(/\bBearer\s+[A-Za-z0-9._-]{10,}/gi, 'Bearer [REDACTED_TOKEN]')
            .replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"'<>]+/gi, '$1[REDACTED_KEY]')
            .replace(/(?:GEMINI_API_KEYS?|ELEVENLABS_API_KEY|CUSTOM_AI_KEY|SERPER_API_KEY|TAVILY_API_KEY|AGENT_SECRET_KEY|PASSWORD|SECRET_KEY|PRIVATE_KEY|COOKIE)\s*[:=]\s*[^\s\n"']+/gi, '[REDACTED_SECRET]');
    }
    if (Array.isArray(input)) return input.map(redactSecrets);
    if (typeof input === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(input)) {
            if (/^(?:apiKey|api_key|secret|password|token|cookie|authorization|agent_secret_key)$/i.test(k) && typeof v === 'string') {
                out[k] = '[REDACTED_SECRET]';
            } else {
                out[k] = redactSecrets(v);
            }
        }
        return out;
    }
    return input;
}

class SecurityGovernance {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.auditLogPath = options.auditLogPath || path.join(this.baseDir, 'memory', 'evolution', 'audit_logs.jsonl');
        fs.mkdirSync(path.dirname(this.auditLogPath), { recursive: true });
    }

    logAudit(eventType, details = {}) {
        try {
            const entry = {
                ts: new Date().toISOString(),
                eventType: String(eventType || 'AUDIT_EVENT'),
                ...redactSecrets(details)
            };
            fs.appendFileSync(this.auditLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
            return entry;
        } catch (_) {
            return null;
        }
    }

    readAuditLogs(limit = 50) {
        if (!fs.existsSync(this.auditLogPath)) return [];
        try {
            const lines = fs.readFileSync(this.auditLogPath, 'utf8').split(/\r?\n/).filter(Boolean);
            return lines.slice(-limit).map(l => {
                try { return JSON.parse(l); } catch (_) { return null; }
            }).filter(Boolean);
        } catch (_) {
            return [];
        }
    }

    /**
     * Least-Privilege Role + Tool Permission Enforcement.
     */
    authorizeToolCall({ agentRole = 'developer', toolName = '', args = {}, context = {} } = {}) {
        const role = String(agentRole || 'developer').toLowerCase();
        const tool = String(toolName || '').toUpperCase().trim();
        const rolePolicy = ROLE_TOOL_POLICIES[role] || ROLE_TOOL_POLICIES.developer;

        if (rolePolicy.deny && rolePolicy.deny.has(tool) && !context?.allowEscalatedTool) {
            this.logAudit('LEAST_PRIVILEGE_DENIED', { agentRole: role, toolName: tool });
            return {
                allowed: false,
                reason: `Least-Privilege Policy: role [${role}] is not permitted to execute [${tool}]`
            };
        }

        // Prevent SSRF / internal metadata endpoint probes in URL-fetching tools
        if (/^(?:READ_URL|FETCH_WEBPAGE|BROWSE_WEB|SCRAPE_URL)$/i.test(tool)) {
            const targetUrl = String(args?.url || args?.href || '');
            if (/^https?:\/\/(?:169\.254\.169\.254|127\.0\.0\.1:\d+\/(?:admin|internal)|0\.0\.0\.0|localhost:\d+\/admin|metadata\.google\.internal)/i.test(targetUrl)) {
                this.logAudit('SSRF_TARGET_BLOCKED', { agentRole: role, toolName: tool, url: targetUrl.slice(0, 120) });
                return {
                    allowed: false,
                    reason: `SSRF Policy: internal metadata or admin URL blocked for [${tool}]`
                };
            }
        }

        // Prevent RUN_CMD from invoking sensitive privilege/credential mutations autonomously
        if (tool === 'RUN_CMD') {
            const cmd = String(args?.command || '');
            if (/\b(?:chmod\s+777|chown\s+root|net\s+user|icacls\s+.*\/grant|reg\s+add|curl\s+.*(?:-d|--data).*API_KEY)\b/i.test(cmd)) {
                this.logAudit('PRIVILEGE_CMD_BLOCKED', { agentRole: role, command: cmd.slice(0, 120) });
                return {
                    allowed: false,
                    reason: 'Blocked high-risk permission/credential mutation command'
                };
            }
        }

        return { allowed: true };
    }

    /**
     * Check whether action falls into high-impact HITL approval category.
     */
    checkHighImpactApproval(toolName = '', args = {}, context = {}) {
        const tool = String(toolName || '').toUpperCase().trim();
        if (context?.benchmark && !HIGH_IMPACT_TOOLS[tool]?.riskLevel?.includes('CRITICAL')) {
            return { requiresApproval: false };
        }
        const approved = Array.isArray(context?.approvedTools) ? context.approvedTools : [];
        if (approved.includes(tool) || approved.includes('*')) {
            return { requiresApproval: false };
        }

        const spec = HIGH_IMPACT_TOOLS[tool];
        if (spec) {
            this.logAudit('HITL_REQUIRED', { toolName: tool, riskLevel: spec.riskLevel, reason: spec.reason });
            return { requiresApproval: true, tool, ...spec };
        }

        // Detect high-impact external/deploy/payment keywords inside WRITE/CMD/BROWSER tools
        if (tool === 'BROWSER_ACTION' || tool === 'BROWSE_WEB') {
            const actions = Array.isArray(args?.actions) ? args.actions : [];
            if (actions.some(a => /\b(?:submit|send_mail|checkout|purchase|pay|transfer|delete_account|deploy|grant_access)\b/i.test(String(a?.type || a?.action || a?.selector || '')))) {
                this.logAudit('HITL_REQUIRED', { toolName: tool, riskLevel: 'HIGH', reason: 'High-impact browser submit/transaction action' });
                return { requiresApproval: true, tool, riskLevel: 'HIGH', reason: 'High-impact browser transaction or account/form submission' };
            }
        }
        return { requiresApproval: false };
    }

    /**
     * Enforce separation across Tier 1 (Knowledge) -> Tier 2 (Strategy) -> Tier 3 (Config) vs forbidden Tier 4 (Core JS/Python self-modification).
     */
    authorizeEvolutionAction({ tier, targetPath = null, approved = false } = {}) {
        if (tier === MUTATION_TIERS.TIER_4_CORE_SOURCE) {
            this.logAudit('AUTONOMOUS_SOURCE_EDIT_BLOCKED', { tier, targetPath });
            return {
                allowed: false,
                reason: 'Autonomous runtime source code modification (Tier 4) is strictly prohibited without human approval & CI review.'
            };
        }
        if (targetPath && /\.(?:js|ts|py)$/i.test(String(targetPath)) && !String(targetPath).includes(`${path.sep}memory${path.sep}`)) {
            this.logAudit('AUTONOMOUS_SOURCE_EDIT_BLOCKED', { tier, targetPath });
            return {
                allowed: false,
                reason: 'Cannot autonomously overwrite runtime source files outside governed memory/harness registry.'
            };
        }
        return { allowed: true, tier };
    }
}

module.exports = {
    SecurityGovernance,
    ROLE_TOOL_POLICIES,
    HIGH_IMPACT_TOOLS,
    MUTATION_TIERS,
    redactSecrets
};
