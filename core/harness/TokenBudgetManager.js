/**
 * core/harness/TokenBudgetManager.js
 * Phase 7 & Phase 11 Cost, Budgeting, Difficulty Model Selection & Compression Engine:
 * - Strictly separates token accounting across: execution, verification, reflection, optimization, benchmark
 * - Enforces background optimization quota caps so user workload quota is never exhausted
 * - Computes Cost per Successful Task, Cost per Verified Task, Success per Dollar, Verification/Optimization Overhead
 * - Provides Difficulty-Based Model Selection & Head/Tail Tool Result Compression
 */

const fs = require('fs');
const path = require('path');

const TOKEN_CATEGORIES = Object.freeze([
    'execution',
    'verification',
    'reflection',
    'optimization',
    'benchmark'
]);

// Approximate per-1M token USD rates (input / output blended estimation when provider rates vary)
const DEFAULT_MODEL_RATES_PER_1M = Object.freeze({
    'gemini-3.5-flash-lite': { input: 0.075, output: 0.30 },
    'gemini-3.1-flash-lite-preview': { input: 0.075, output: 0.30 },
    'gemini-3.1-flash-lite': { input: 0.075, output: 0.30 },
    'gemini-flash-lite-latest': { input: 0.075, output: 0.30 },
    'gemini-3.5-flash': { input: 0.15, output: 0.60 },
    'gemini-3-flash-preview': { input: 0.15, output: 0.60 },
    'gemini-3.6-flash': { input: 0.30, output: 1.20 },
    'default': { input: 0.15, output: 0.60 }
});

function round6(val) {
    return Math.round((Number(val) || 0) * 1000000) / 1000000;
}

class TokenBudgetManager {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.ledgerPath = options.ledgerPath || path.join(this.baseDir, 'memory', 'harness', 'token_cost_ledger.json');
        this.optimizationHourlyCap = Number(options.optimizationHourlyCap || 200000);
        this.optimizationDailyCap = Number(options.optimizationDailyCap || 800000);
        this.verificationBudgetRatio = Number(options.verificationBudgetRatio || 0.35);
        this.rates = { ...DEFAULT_MODEL_RATES_PER_1M, ...(options.rates || {}) };
        this._records = this._loadLedger();
    }

    _loadLedger() {
        try {
            if (fs.existsSync(this.ledgerPath)) {
                const parsed = JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8'));
                if (Array.isArray(parsed)) return parsed.slice(-1000);
            }
        } catch (_) {}
        return [];
    }

    _persistLedger() {
        try {
            fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
            const tmp = `${this.ledgerPath}.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(this._records.slice(-1000), null, 2), 'utf8');
            fs.renameSync(tmp, this.ledgerPath);
        } catch (_) {}
    }

    estimateCostUsd(model = 'default', promptTokens = 0, completionTokens = 0, totalTokens = 0) {
        const rate = this.rates[model] || this.rates.default;
        const pTok = Number(promptTokens || 0);
        const cTok = Number(completionTokens || 0);
        if (pTok > 0 || cTok > 0) {
            return round6((pTok / 1e6) * rate.input + (cTok / 1e6) * rate.output);
        }
        // Fallback 75% input / 25% output split when provider only returns totalTokens
        const tot = Number(totalTokens || 0);
        return round6(((tot * 0.75) / 1e6) * rate.input + ((tot * 0.25) / 1e6) * rate.output);
    }

    record({
        category = 'execution',
        taskId = '',
        domain = 'general',
        model = 'default',
        promptTokens = 0,
        completionTokens = 0,
        totalTokens = 0,
        latencyMs = 0,
        success = true,
        verified = false,
        source = 'runtime'
    } = {}) {
        const cleanCat = TOKEN_CATEGORIES.includes(category) ? category : 'execution';
        const pTok = Math.max(0, Number(promptTokens || 0));
        const cTok = Math.max(0, Number(completionTokens || 0));
        const tot = Math.max(0, Number(totalTokens || (pTok + cTok)));
        const costUsd = this.estimateCostUsd(model, pTok, cTok, tot);

        const rec = {
            ts: Date.now(),
            timestamp: new Date().toISOString(),
            category: cleanCat,
            taskId,
            domain,
            model,
            promptTokens: pTok,
            completionTokens: cTok,
            totalTokens: tot,
            costUsd,
            latencyMs: Math.max(0, Number(latencyMs || 0)),
            success: Boolean(success),
            verified: Boolean(verified),
            source
        };
        this._records.push(rec);
        if (this._records.length > 1000) this._records.shift();
        this._persistLedger();
        return rec;
    }

    /**
     * Enforce hourly/daily ceilings strictly on background optimization + reflection so interactive tasks retain priority.
     */
    canSpendOptimizationTokens(estimatedAdditionalTokens = 10000) {
        const now = Date.now();
        const hourCutoff = now - 3600000;
        const dayCutoff = now - 86400000;
        const optCats = new Set(['optimization', 'reflection']);

        let hourlySpent = 0;
        let dailySpent = 0;
        for (const r of this._records) {
            if (!optCats.has(r.category)) continue;
            if (r.ts >= dayCutoff) dailySpent += r.totalTokens;
            if (r.ts >= hourCutoff) hourlySpent += r.totalTokens;
        }

        if (hourlySpent + estimatedAdditionalTokens > this.optimizationHourlyCap) {
            return {
                allowed: false,
                reason: `hourly_optimization_cap_reached (${hourlySpent}/${this.optimizationHourlyCap})`,
                hourlySpent,
                dailySpent
            };
        }
        if (dailySpent + estimatedAdditionalTokens > this.optimizationDailyCap) {
            return {
                allowed: false,
                reason: `daily_optimization_cap_reached (${dailySpent}/${this.optimizationDailyCap})`,
                hourlySpent,
                dailySpent
            };
        }
        return {
            allowed: true,
            reason: 'within_budget',
            hourlyRemaining: this.optimizationHourlyCap - hourlySpent,
            dailyRemaining: this.optimizationDailyCap - dailySpent
        };
    }

    /**
     * Difficulty-based model routing (Phase 7 + Phase 2): avoids burning expensive models on trivial/localized tasks.
     */
    static selectModelByDifficulty({
        complexityScore = 2,
        mode = 'standard',
        role = 'developer',
        requiresVision = false,
        requiresDeepReasoning = false,
        modelRouter = null,
        poolKeys = [],
        strictPinnedModel = null
    } = {}) {
        if (strictPinnedModel) {
            return { model: strictPinnedModel, tier: 'PINNED', reason: 'strict_experiment_pin' };
        }
        let targetMode = mode || 'standard';
        if (role === 'proposer_light' || role === 'summarizer' || role === 'filter' || (!requiresVision && !requiresDeepReasoning && complexityScore <= 1)) {
            targetMode = 'fast';
        } else if (requiresVision || requiresDeepReasoning || complexityScore >= 4) {
            targetMode = 'autonomous';
        }
        if (modelRouter && typeof modelRouter.resolveModel === 'function') {
            const resolved = modelRouter.resolveModel(role, targetMode, '', poolKeys);
            return {
                model: resolved,
                tier: targetMode === 'fast' ? 'FAST' : (targetMode === 'autonomous' ? 'REASONING_OR_STANDARD' : 'STANDARD'),
                reason: `difficulty_score_${complexityScore}_mode_${targetMode}`
            };
        }
        const fallback = targetMode === 'fast'
            ? (process.env.GEMINI_MODEL_FAST || 'gemini-3.5-flash-lite')
            : (process.env.GEMINI_MODEL || 'gemini-3.5-flash');
        return { model: fallback, tier: targetMode.toUpperCase(), reason: 'env_default' };
    }

    /**
     * Allocate bounded verification step/token budgets relative to primary execution cost.
     */
    static allocateVerificationBudget({ primaryTokens = 0, primaryStepCount = 0, remainingMs = 90000, taskLevel = 1 } = {}) {
        const lowTime = remainingMs < 65000;
        if (lowTime) {
            return { allowVerification: false, maxVerifySteps: 0, maxVerifyTokens: 0, reason: 'deadline_guard' };
        }
        const maxVerifySteps = taskLevel >= 2 ? 7 : 5;
        const baseCap = Math.max(2500, Math.round(Math.max(4000, primaryTokens) * 0.65));
        return {
            allowVerification: true,
            maxVerifySteps: primaryStepCount === 0 ? Math.min(4, maxVerifySteps) : maxVerifySteps,
            maxVerifyTokens: Math.min(18000, baseCap),
            reason: 'allocated'
        };
    }

    /**
     * Intelligent head + numbers/tables + tail compression for oversized tool outputs (cuts token waste without losing facts).
     */
    static compressToolResult(rawText = '', maxChars = 4200) {
        const text = String(rawText || '');
        if (text.length <= maxChars) return { text, compressed: false, originalChars: text.length, keptChars: text.length };
        const headBudget = Math.floor(maxChars * 0.45);
        const tailBudget = Math.floor(maxChars * 0.40);
        const midBudget = Math.max(200, maxChars - headBudget - tailBudget - 120);

        const head = text.slice(0, headBudget);
        const tail = text.slice(-tailBudget);
        // Preserve compact key lines (FINAL, errors, numbers, URLs) from middle span
        const midLines = text.slice(headBudget, text.length - tailBudget).split(/\r?\n/)
            .filter(l => /\b(?:error|total|count|mean|median|final|http|doi|%|=\s*\d|\|)\b/i.test(l))
            .slice(0, 12)
            .join('\n')
            .slice(0, midBudget);

        const out = [
            head,
            `\n... [TOOL OUTPUT COMPRESSED: omitted ${text.length - head.length - tail.length} chars] ...`,
            midLines ? `[KEY MIDDLE LINES]:\n${midLines}` : '',
            tail
        ].filter(Boolean).join('\n');
        return {
            text: out,
            compressed: true,
            originalChars: text.length,
            keptChars: out.length
        };
    }

    /**
     * Build full separated Cost & Performance Report required by Phase 7.
     */
    getReport(windowMs = null) {
        const cutoff = windowMs ? (Date.now() - windowMs) : 0;
        const rows = cutoff ? this._records.filter(r => r.ts >= cutoff) : this._records;

        const byCategory = {};
        for (const cat of TOKEN_CATEGORIES) {
            byCategory[cat] = { count: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, avgLatencyMs: 0 };
        }

        for (const r of rows) {
            const b = byCategory[r.category] || byCategory.execution;
            b.count++;
            b.totalTokens += r.totalTokens;
            b.promptTokens += r.promptTokens;
            b.completionTokens += r.completionTokens;
            b.costUsd = round6(b.costUsd + r.costUsd);
            b.avgLatencyMs += r.latencyMs;
        }
        for (const cat of TOKEN_CATEGORIES) {
            if (byCategory[cat].count > 0) {
                byCategory[cat].avgLatencyMs = Math.round(byCategory[cat].avgLatencyMs / byCategory[cat].count);
            }
        }

        // Normal user execution vs benchmark separation!
        const nonBenchmarkExec = rows.filter(r => r.category === 'execution');
        const successfulTasks = nonBenchmarkExec.filter(r => r.success);
        const verifiedTasks = nonBenchmarkExec.filter(r => r.success && r.verified);

        const execTokensTotal = byCategory.execution.totalTokens;
        const execCostUsd = byCategory.execution.costUsd;
        const verifTokensTotal = byCategory.verification.totalTokens;
        const optTokensTotal = byCategory.optimization.totalTokens + byCategory.reflection.totalTokens;

        return {
            sampleRecords: rows.length,
            byCategory,
            normalExecutionSummary: {
                totalTasks: nonBenchmarkExec.length,
                successfulTasks: successfulTasks.length,
                verifiedTasks: verifiedTasks.length,
                avgTokensPerTask: nonBenchmarkExec.length > 0 ? Math.round(execTokensTotal / nonBenchmarkExec.length) : 0,
                avgLatencyMs: byCategory.execution.avgLatencyMs,
                totalExecutionCostUsd: execCostUsd,
                costPerSuccessfulTaskUsd: successfulTasks.length > 0 ? round6(execCostUsd / successfulTasks.length) : 0,
                costPerVerifiedTaskUsd: verifiedTasks.length > 0 ? round6(execCostUsd / verifiedTasks.length) : 0,
                tokensPerSuccessfulTask: successfulTasks.length > 0 ? Math.round(execTokensTotal / successfulTasks.length) : 0,
                successPerDollar: execCostUsd > 0 ? Math.round((successfulTasks.length / execCostUsd) * 100) / 100 : null
            },
            overheads: {
                verificationTokens: verifTokensTotal,
                verificationOverheadRatio: execTokensTotal > 0 ? Math.round((verifTokensTotal / execTokensTotal) * 10000) / 10000 : 0,
                optimizationAndReflectionTokens: optTokensTotal,
                optimizationOverheadRatio: execTokensTotal > 0 ? Math.round((optTokensTotal / execTokensTotal) * 10000) / 10000 : 0,
                benchmarkTokensIsolated: byCategory.benchmark.totalTokens
            }
        };
    }
}

module.exports = {
    TokenBudgetManager,
    TOKEN_CATEGORIES,
    DEFAULT_MODEL_RATES_PER_1M
};
