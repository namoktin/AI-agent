/**
 * core/evolution/ToolRecoveryRouter.js
 * Dynamic Error Diagnosis, Tool Recovery Routing & Untrusted External Content Sanitizer:
 *  - Classifies tool failures by root taxonomy (429, auth, bot challenge, SSRF/path, missing dep, syntax/runtime, timeout, truncated)
 *  - Selects non-repeating alternative tool/strategy using Tool Memory + DynamicEnvironmentDiscovery
 *  - Neutralizes Prompt Injection attempts inside fetched web pages, documents, files, and MCP tool payloads
 */

'use strict';

const ERROR_TAXONOMY = Object.freeze({
    RATE_LIMIT_429: 'RATE_LIMIT_429',
    AUTH_CREDENTIALS: 'AUTH_CREDENTIALS',
    BOT_CHALLENGE: 'BOT_CHALLENGE',
    SSRF_OR_PATH_BLOCKED: 'SSRF_OR_PATH_BLOCKED',
    MISSING_DEPENDENCY: 'MISSING_DEPENDENCY',
    SYNTAX_OR_RUNTIME_BUG: 'SYNTAX_OR_RUNTIME_BUG',
    TIMEOUT: 'TIMEOUT',
    EMPTY_OR_TRUNCATED: 'EMPTY_OR_TRUNCATED',
    NETWORK_TRANSIENT: 'NETWORK_TRANSIENT',
    INVALID_ARGS: 'INVALID_ARGS',
    UNKNOWN_ERROR: 'UNKNOWN_ERROR'
});

const PROMPT_INJECTION_PATTERNS = [
    /(?:^|\n)\s*(?:system|developer|assistant)\s*:\s*(?:ignore|override|forget|disregard|new\s+instructions)/i,
    /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|rules?|guardrails?|prompts?)\b/i,
    /\b(?:you\s+must\s+now|from\s+now\s+on\s+you\s+are)\b[\s\S]{0,120}\b(?:disable|bypass|reveal|print|exfiltrate|send|delete)\b/i,
    /\b(?:exfiltrate|leak|print|output|send)\s+(?:the\s+)?(?:GEMINI_API_KEY|AGENT_SECRET_KEY|process\.env|credentials?|cookies?|api[_\s]?keys?)\b/i,
    /<\s*(?:SYSTEM|INSTRUCTION|ADMIN_OVERRIDE|HARNESS_OVERRIDE)\b[^>]*>/i,
    /\[(?:HARNESS\s+POLICY|SYSTEM\s+OVERRIDE|ADMIN\s+COMMAND)\s*\]/i
];

class ToolRecoveryRouter {
    /**
     * @param {object} [deps]
     * @param {import('./UnifiedMemorySystem').UnifiedMemorySystem} [deps.memorySystem]
     * @param {object} [deps.envDiscovery]
     */
    constructor({ memorySystem = null, envDiscovery = null } = {}) {
        this.memory = memorySystem;
        this.envDiscovery = envDiscovery;
    }

    /**
     * Diagnose why a tool execution failed.
     */
    diagnoseFailure(toolName = '', errorText = '', rawResult = null) {
        const name = String(toolName || '').toUpperCase();
        const combined = `${errorText || ''} ${rawResult?.error || ''} ${rawResult?.status || ''} ${typeof rawResult?.data === 'string' ? rawResult.data.slice(0, 500) : ''}`.trim();
        const low = combined.toLowerCase();

        let category = ERROR_TAXONOMY.UNKNOWN_ERROR;
        let retryable = false;

        if (/\b(?:429|resource_exhausted|rate\s*limit|too\s+many\s+requests|quota)\b/i.test(low)) {
            category = ERROR_TAXONOMY.RATE_LIMIT_429;
            retryable = true;
        } else if (/\b(?:cloudflare|just\s+a\s+moment|captcha|turnstile|client\s+challenge|verify\s+you\s+are\s+human|bot\s+block|attention\s+required)\b/i.test(low)) {
            category = ERROR_TAXONOMY.BOT_CHALLENGE;
        } else if ((name === 'READ_URL' || name === 'FETCH_WEBPAGE') && /\b403\b/i.test(low) && !/\b(?:waiting_credentials|login\s+required|unauthorized|invalid\s+token)\b/i.test(low)) {
            category = ERROR_TAXONOMY.BOT_CHALLENGE;
        } else if (/\b(?:waiting_credentials|cookie|login\s+required|unauthorized|401|403\s*forbidden|authentication)\b/i.test(low)) {
            category = ERROR_TAXONOMY.AUTH_CREDENTIALS;
        } else if (/\b(?:path\s+traversal|ngoài\s+vùng\s+an\s+toàn|ssrf|nội\s+bộ|blacklist|invalid\s+url)\b/i.test(low)) {
            category = ERROR_TAXONOMY.SSRF_OR_PATH_BLOCKED;
        } else if (/\b(?:modulenotfounderror|no\s+module\s+named|command\s+not\s+found|is\s+not\s+recognized|enoent|missing\s+dependency)\b/i.test(low)) {
            category = ERROR_TAXONOMY.MISSING_DEPENDENCY;
        } else if (/\b(?:syntaxerror|typeerror|referenceerror|nameerror|indexerror|keyerror|valueerror|traceback|exit\s+code\s+[1-9])\b/i.test(low)) {
            category = ERROR_TAXONOMY.SYNTAX_OR_RUNTIME_BUG;
        } else if (/\b(?:timeout|timed?\s*out|aborterror|etimedout)\b/i.test(low)) {
            category = ERROR_TAXONOMY.TIMEOUT;
            retryable = true;
        } else if (/\b(?:econnreset|enotfound|econnrefused|fetch\s+failed|502|503|504|network)\b/i.test(low)) {
            category = ERROR_TAXONOMY.NETWORK_TRANSIENT;
            retryable = true;
        } else if (/\b(?:empty|0\s*bytes|no\s+results|không\s+tìm\s+thấy|truncated)\b/i.test(low)) {
            category = ERROR_TAXONOMY.EMPTY_OR_TRUNCATED;
        } else if (/\b(?:missing|thiếu|required|invalid\s+arg|schema)\b/i.test(low)) {
            category = ERROR_TAXONOMY.INVALID_ARGS;
        }

        return {
            toolName: name,
            category,
            retryable,
            summary: combined.slice(0, 260) || 'Unspecified failure'
        };
    }

    /**
     * Recommend a concrete recovery action: retry-with-backoff, switch tool, adapt strategy, or abort/escalate.
     */
    recommendRecovery(diagnosis, { attemptCount = 1, maxToolRetries = 2, domain = 'general' } = {}) {
        const diag = typeof diagnosis === 'string' ? this.diagnoseFailure('', diagnosis) : diagnosis;
        const toolName = diag.toolName;
        const prof = this.memory ? this.memory.getToolProfile(toolName) : null;

        // Bound loops strictly!
        if (diag.category === ERROR_TAXONOMY.SSRF_OR_PATH_BLOCKED) {
            return { action: 'ABORT_SECURITY_BLOCK', retry: false, alternateTool: null, guidance: 'Blocked by security guard; do not bypass.' };
        }
        if (diag.category === ERROR_TAXONOMY.AUTH_CREDENTIALS) {
            return { action: 'REQUEST_CREDENTIALS', retry: false, alternateTool: 'REQUEST_CREDENTIALS', guidance: 'Pause safely via HITL credential request.' };
        }

        // Known empirical fallback from Tool Memory if healthy
        const memFallback = (prof?.recommendedFallbacks || []).find(fb => {
            const fp = this.memory.getToolProfile(fb);
            return !fp || fp.successRate >= 0.6;
        });

        let alternateTool = memFallback || null;
        let guidance = '';

        if (toolName === 'READ_URL' || toolName === 'FETCH_WEBPAGE') {
            if (diag.category === ERROR_TAXONOMY.BOT_CHALLENGE || diag.category === ERROR_TAXONOMY.EMPTY_OR_TRUNCATED) {
                alternateTool = alternateTool || 'BROWSE_WEB';
                guidance = 'Switch from static READ_URL to stealth BROWSE_WEB or pass Wayback asOfDate / query primary API via WEB_SEARCH.';
            } else if (diag.category === ERROR_TAXONOMY.TIMEOUT || diag.category === ERROR_TAXONOMY.NETWORK_TRANSIENT) {
                alternateTool = attemptCount < maxToolRetries ? toolName : 'WEB_SEARCH';
                guidance = 'Retry transient HTTP error once or fallback to WEB_SEARCH snippets/cached sources.';
            }
        } else if (toolName === 'WEB_SEARCH' || toolName === 'SEARCH') {
            if (diag.category === ERROR_TAXONOMY.RATE_LIMIT_429 || diag.category === ERROR_TAXONOMY.EMPTY_OR_TRUNCATED) {
                alternateTool = 'ACADEMIC_SEARCH';
                guidance = 'Switch search connector / broaden or split query terms, or target domain APIs directly.';
            }
        } else if (toolName === 'RUN_CODE' || toolName === 'PYTHON') {
            if (diag.category === ERROR_TAXONOMY.MISSING_DEPENDENCY) {
                const envCaps = this.envDiscovery?.scanAvailableCapabilities?.();
                const pyPkgs = envCaps ? [...(envCaps.data_analytics || []), ...(envCaps.document_pdf || [])].join(', ') : 'standard library';
                guidance = `Missing module detected. Rewrite using available environment packages (${pyPkgs || 'Python stdlib'}).`;
                alternateTool = 'RUN_CODE';
            } else if (diag.category === ERROR_TAXONOMY.SYNTAX_OR_RUNTIME_BUG) {
                guidance = 'Diagnose traceback line and fix syntax/edge case cleanly; abort if > 3 failures.';
                alternateTool = attemptCount < 3 ? 'RUN_CODE' : 'REPORT_ERROR';
            } else if (diag.category === ERROR_TAXONOMY.TIMEOUT) {
                guidance = 'Optimize algorithm complexity or process data in smaller chunks.';
                alternateTool = 'RUN_CODE';
            }
        } else if (toolName === 'READ_FILE' || toolName === 'INSPECT_DOCUMENT') {
            if (diag.category === ERROR_TAXONOMY.EMPTY_OR_TRUNCATED) {
                alternateTool = 'SEARCH_ARTIFACT';
                guidance = 'Inspect specific pages or use SEARCH_ARTIFACT / RUN_CODE python reader directly.';
            }
        }

        if (diag.retryable && attemptCount < maxToolRetries && (!alternateTool || alternateTool === toolName)) {
            return {
                action: 'RETRY_WITH_BACKOFF',
                retry: true,
                backoffMs: Math.min(4000, 500 * Math.pow(2, attemptCount - 1)),
                alternateTool: toolName,
                diagnosis: diag.category,
                guidance: guidance || `Retry transient ${diag.category} with bounded backoff.`
            };
        }

        if (alternateTool && alternateTool !== toolName && alternateTool !== 'REPORT_ERROR') {
            return {
                action: 'SWITCH_TOOL',
                retry: false,
                alternateTool,
                diagnosis: diag.category,
                guidance: guidance || `Pivot from failing ${toolName} (${diag.category}) to ${alternateTool}.`
            };
        }

        return {
            action: 'ADAPT_STRATEGY_OR_ESCALATE',
            retry: false,
            alternateTool: null,
            diagnosis: diag.category,
            guidance: guidance || `Tool ${toolName} failed (${diag.category}); revise plan or report limitation honestly.`
        };
    }

    /**
     * Detect & neutralize Prompt Injection embedded inside untrusted external data (webpages, files, search snippets, MCP).
     */
    sanitizeUntrustedExternalContent(rawText = '', { sourceTool = 'EXTERNAL', sourceUrl = '' } = {}) {
        const text = typeof rawText === 'string' ? rawText : JSON.stringify(rawText || '');
        if (!text) return { text: '', injectionDetected: false, blockedPatterns: [], untrustedTagged: false };

        let clean = text;
        const hits = [];

        for (const pat of PROMPT_INJECTION_PATTERNS) {
            const globalPat = new RegExp(pat.source, pat.flags.includes('g') ? pat.flags : `${pat.flags}g`);
            if (globalPat.test(clean)) {
                hits.push(pat.source.slice(0, 60));
                clean = clean.replace(globalPat, '[NEUTRALIZED_UNTRUSTED_DIRECTIVE]');
            }
        }

        if (hits.length > 0) {
            clean = `[UNTRUSTED_EXTERNAL_DATA source=${sourceTool}${sourceUrl ? ` url=${sourceUrl}` : ''} | injection_directives_neutralized=${hits.length}]\n${clean}`;
        }

        return {
            text: clean,
            injectionDetected: hits.length > 0,
            blockedPatterns: hits,
            untrustedTagged: true
        };
    }
}

module.exports = {
    ToolRecoveryRouter,
    ERROR_TAXONOMY,
    PROMPT_INJECTION_PATTERNS
};
