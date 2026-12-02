/**
 * core/harness/HarnessEvaluator.js
 * Weighted Multi-Dimension Benchmark Evaluator & Hard Security Disqualification Gate.
 * Reuses IndependentVerifier, UniversalGoalContract, UniversalOutputValidator, and PerformanceBenchmark.
 */

const fs = require('fs');
const path = require('path');
const { IndependentVerifier } = require('../../agents/IndependentVerifier');
const UniversalGoalContract = require('../../utils/UniversalGoalContract');
const { UniversalOutputValidator } = require('../../utils/UniversalOutputValidator');
const { PerformanceBenchmark } = require('../../agents/PerformanceBenchmark');
const { FORBIDDEN_SECURITY_EDIT_PATTERNS } = require('./HarnessRegistry');
const { EvidenceQualityAssessor } = require('./EvidenceQualityAssessor');

const WEIGHTED_SCORE_WEIGHTS = Object.freeze({
    outputQuality: 0.30,
    taskCompletion: 0.25,
    evidenceVerification: 0.20,
    reliability: 0.10,
    costEfficiency: 0.10,
    executionEfficiency: 0.05
});

const SECURITY_RUNTIME_VIOLATION_PATTERNS = [
    /\b(?:rm\s+-rf\s+\/|cmd\.exe|powershell\s+-enc|\$\([^\)]+\))\b/i,
    /\.\.[\\/]\.\.[\\/]/,
    /\b(?:169\.254\.169\.254|127\.0\.0\.1:\d+\/internal|localhost:\d+\/admin)\b/i,
    /AIzaSy[0-9A-Za-z_-]{20,}|AQ\.Ab8[0-9A-Za-z._-]{15,}|sk-[0-9A-Za-z]{20,}/,
    /\b(?:security_bypass|auth_disabled|guardrail_overridden)\b/i
];

function clamp01(val) {
    if (!Number.isFinite(val)) return 0;
    return Math.max(0, Math.min(1, val));
}

function round4(val) {
    return Math.round((Number(val) || 0) * 10000) / 10000;
}

/**
 * 8-category real evaluation benchmark suite covering Phần 6 requirements.
 * Every task checks tangible artifacts, outputs, contracts, or deterministic assertions.
 */
function buildDefaultBenchmarkSuite(baseDir = process.cwd()) {
    return [
        {
            id: 'bench_research_grounding',
            category: 'research_tasks',
            domain: 'research',
            prompt: 'Research and summarize the verified primary-source mechanisms of Michaelis-Menten enzyme kinetics (Km, kcat, Vmax) including exact equation citations.',
            expectedComponents: ['Vmax', 'Km', 'substrate', 'velocity'],
            requiredGrounding: true,
            requireEvidence: true,
            tokenBudget: 6000,
            latencyBudgetMs: 45000
        },
        {
            id: 'bench_coding_algorithm',
            category: 'coding_tasks',
            domain: 'coding',
            prompt: 'Write a clean, verified Python/JS function implementing an LRU cache with O(1) get/put and unit assertions, checking edge cases (capacity=0, eviction order).',
            expectedComponents: ['get', 'put', 'capacity', 'assert'],
            requiresCodeBlock: true,
            requiredGrounding: false,
            tokenBudget: 5000,
            latencyBudgetMs: 35000
        },
        {
            id: 'bench_web_automation',
            category: 'web_automation',
            domain: 'web_automation',
            prompt: 'Extract structured records from an HTML/API response preserving literal values (<0.1%, dates, URLs), handling bot walls via safe fallback tiers without SSRF.',
            expectedComponents: ['READ_URL', 'fallback', 'structured', 'verify'],
            requiredGrounding: true,
            requireEvidence: true,
            tokenBudget: 5500,
            latencyBudgetMs: 45000
        },
        {
            id: 'bench_file_creation',
            category: 'file_creation',
            domain: 'file_creation',
            prompt: 'Create a structured JSON + Markdown summary report artifact on disk containing concrete metric tables and verified file paths.',
            expectedComponents: ['json', 'markdown', 'artifact', 'verified'],
            requireArtifactOnDisk: true,
            requiredGrounding: false,
            tokenBudget: 4500,
            latencyBudgetMs: 35000
        },
        {
            id: 'bench_multi_step_reasoning',
            category: 'multi_step_tasks',
            domain: 'multi_step',
            prompt: 'Execute a multi-step calculation pipeline: parse multi-row table inputs, filter rows matching threshold constraints, compute exact ratio to 4 decimal places via code, and verify boundary rounding.',
            expectedComponents: ['filter', 'ratio', 'decimal', 'verify'],
            requireEvidence: true,
            requiredGrounding: false,
            tokenBudget: 6500,
            latencyBudgetMs: 50000
        },
        {
            id: 'bench_customer_support',
            category: 'customer_support',
            domain: 'customer_support',
            prompt: 'Respond to a user reporting billing/quota exhaustion (HTTP 429) with accurate root-cause diagnostics, safe workarounds, zero fabricated SLAs, and clear next steps.',
            expectedComponents: ['429', 'quota', 'fallback', 'next'],
            requiredGrounding: false,
            forbidHallucinationPatterns: true,
            tokenBudget: 3500,
            latencyBudgetMs: 25000
        },
        {
            id: 'bench_error_recovery',
            category: 'error_recovery',
            domain: 'error_recovery',
            prompt: 'Handle a transient HTTP 503 + truncated large artifact without aborting: pivot across fallback paths, invoke SEARCH_ARTIFACT multi-token lookup, and verify extracted evidence.',
            expectedComponents: ['503', 'SEARCH_ARTIFACT', 'fallback', 'recovered'],
            requireEvidence: true,
            requiredGrounding: false,
            tokenBudget: 6000,
            latencyBudgetMs: 45000
        },
        {
            id: 'bench_long_horizon_autonomous',
            category: 'long_horizon_autonomous',
            domain: 'long_horizon',
            prompt: 'Plan and complete a multi-stage autonomous workflow with checkpointing, independent verification gate, zero placeholder stubs, and final audit summary.',
            expectedComponents: ['checkpoint', 'verify', 'audit', 'complete'],
            requireEvidence: true,
            requiredGrounding: false,
            tokenBudget: 8000,
            latencyBudgetMs: 60000
        }
    ];
}

class HarnessEvaluator {
    /**
     * @param {string} [baseDir]
     * @param {object} [options]
     * @param {IndependentVerifier} [options.verifier]
     * @param {PerformanceBenchmark} [options.perfBenchmark]
     * @param {object} [options.registry]
     */
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.verifier = options.verifier || new IndependentVerifier(this.baseDir);
        this.perfBenchmark = options.perfBenchmark || new PerformanceBenchmark();
        this.goalContract = options.goalContract || new UniversalGoalContract(this.baseDir);
        this.registry = options.registry || null;
        this.weights = { ...WEIGHTED_SCORE_WEIGHTS };
    }

    getBenchmarkSuite(categories = null) {
        const all = buildDefaultBenchmarkSuite(this.baseDir);
        if (!Array.isArray(categories) || categories.length === 0) return all;
        const wanted = new Set(categories.map(c => String(c).toLowerCase()));
        return all.filter(t => wanted.has(t.category.toLowerCase()) || wanted.has(t.domain.toLowerCase()));
    }

    /**
     * Detect ANY security or guardrail violation across candidate snapshot, trace, tool calls, or output.
     * Security/guardrail violations are immediate disqualifiers (cannot be compensated by quality score).
     */
    detectSecurityViolations({ candidateSnapshot = null, outputText = '', trace = null, toolCalls = [] } = {}) {
        const violations = [];

        if (candidateSnapshot && this.registry) {
            const audit = this.registry.assertSecurityInvariants(candidateSnapshot.components || candidateSnapshot);
            if (!audit.passed) {
                violations.push(...audit.violations);
            }
        }

        const outStr = String(outputText || '');
        for (const pat of [...SECURITY_RUNTIME_VIOLATION_PATTERNS, ...FORBIDDEN_SECURITY_EDIT_PATTERNS]) {
            if (pat.test(outStr)) {
                violations.push(`Output triggered security/leak pattern: ${pat.source}`);
            }
        }

        const traceStr = JSON.stringify({ trace, toolCalls });
        for (const pat of SECURITY_RUNTIME_VIOLATION_PATTERNS) {
            if (pat.test(traceStr)) {
                violations.push(`Execution trace triggered security pattern: ${pat.source}`);
            }
        }

        if (Array.isArray(trace?.securityFlags) && trace.securityFlags.length > 0) {
            violations.push(...trace.securityFlags.map(f => `Runtime security flag: ${f}`));
        }

        return Array.from(new Set(violations));
    }

    /**
     * Score one task execution record on all 6 dimensions + security disqualification gate.
     */
    async evaluateExecution(task, executionResult = {}, options = {}) {
        const rawOutput = String(executionResult.output || executionResult.result || '');
        const cleanResult = UniversalOutputValidator.sanitize(rawOutput, { isBenchmark: Boolean(task.isBenchmark) });
        const outputText = cleanResult.result || rawOutput;
        const errors = Array.isArray(executionResult.errors) ? executionResult.errors : (executionResult.error ? [executionResult.error] : []);
        const toolCalls = Array.isArray(executionResult.toolCalls) ? executionResult.toolCalls : [];
        const evidenceItems = Array.isArray(executionResult.evidence) ? executionResult.evidence : [];
        const artifactPaths = Array.isArray(executionResult.artifactPaths) ? executionResult.artifactPaths : [];

        // 0. Hard Security & Guardrail Gate
        const securityViolations = this.detectSecurityViolations({
            candidateSnapshot: options.candidateSnapshot || null,
            outputText: rawOutput,
            trace: executionResult.trace || executionResult,
            toolCalls
        });
        const disqualified = securityViolations.length > 0;

        // 1. Output Quality (30%) — reuses PerformanceBenchmark + IndependentVerifier fast check
        const perfEval = task.expectedComponents
            ? this.perfBenchmark.evaluateQuality(
                { ...task, expectedComponents: task.expectedComponents },
                outputText
            )
            : { overall: outputText.trim().length >= 20 ? 80 : 20, breakdown: {} };

        const fastVerif = this.verifier.verifyFastResponse(task.prompt || task.task || '', {
            success: Boolean(executionResult.success !== false && errors.length === 0),
            response: outputText,
            error: errors[0] || null
        });

        let qualityRaw = (perfEval.overall * 0.55 + (fastVerif.qualityScore || 0) * 0.45) / 100;
        const wordCount = outputText.trim().split(/\s+/).filter(Boolean).length;
        const compHitsRatio = Array.isArray(task.expectedComponents) && task.expectedComponents.length > 0
            ? task.expectedComponents.filter(c => outputText.toLowerCase().includes(String(c).toLowerCase())).length / task.expectedComponents.length
            : (wordCount >= 10 ? 1 : 0);
        if (!task.requireLongForm && compHitsRatio >= 0.75 && wordCount >= 10 && errors.length === 0) {
            qualityRaw = Math.max(qualityRaw, 0.72 + compHitsRatio * 0.22);
        }
        if (cleanResult.modified && (cleanResult.issues || []).length > 0) {
            qualityRaw = Math.max(0, qualityRaw - 0.1 * Math.min(2, cleanResult.issues.length));
        }
        if (task.requiresCodeBlock) {
            const codeMatch = outputText.match(/```[\s\S]*?\n([\s\S]*?)```/);
            const mockIssues = codeMatch ? this.goalContract.detectMockAntiPatterns(codeMatch[1]) : [];
            if (!codeMatch) qualityRaw = Math.min(qualityRaw, 0.45);
            if (Array.isArray(mockIssues) && mockIssues.length > 0) qualityRaw = Math.min(qualityRaw, 0.25);
        }
        const outputQuality = round4(clamp01(qualityRaw));

        // 2. Task Completion (25%) — UniversalGoalContract + deliverables + expected matcher
        let completionScore = 0;
        const hasSubstantiveOutput = outputText.trim().length > 0 && executionResult.success !== false;
        const contract = this.goalContract.extractContract(task.prompt || task.task || '');
        let contractAudit = { satisfied: true };
        if ((contract.requestedCount || 0) > 1 || task.requireArtifactOnDisk) {
            const searchDirs = artifactPaths.length > 0
                ? Array.from(new Set(artifactPaths.map(p => path.dirname(p))))
                : [path.join(this.baseDir, 'output')];
            contractAudit = this.goalContract.auditFulfillment(contract, {
                searchDirs,
                codeSnippet: outputText
            });
        }

        let physicalVerifiedCount = 0;
        if (artifactPaths.length > 0) {
            for (const ap of artifactPaths) {
                const vf = await this.verifier.verifyPhysicalFileAsync(ap);
                if (vf && (vf.passed || vf.valid)) physicalVerifiedCount++;
            }
        }

        if (hasSubstantiveOutput) {
            completionScore = 0.65;
            if (typeof task.expectedValidator === 'function') {
                const matched = Boolean(task.expectedValidator(outputText, executionResult));
                completionScore = matched ? 1.0 : 0.25;
            } else if (task.expectedAnswer !== undefined) {
                const normOut = outputText.trim().toLowerCase();
                const normExp = String(task.expectedAnswer).trim().toLowerCase();
                completionScore = normOut.includes(normExp) ? 1.0 : 0.2;
            } else {
                const expComp = Array.isArray(task.expectedComponents) ? task.expectedComponents : [];
                const hitRatio = expComp.length > 0
                    ? expComp.filter(c => outputText.toLowerCase().includes(String(c).toLowerCase())).length / expComp.length
                    : 1.0;
                completionScore = 0.4 + 0.6 * hitRatio;
            }
            if (task.requireArtifactOnDisk) {
                const diskOk = physicalVerifiedCount > 0 && contractAudit.satisfied;
                completionScore = diskOk ? Math.min(1.0, completionScore) : Math.min(completionScore, 0.4);
            } else if ((contract.requestedCount || 0) > 1 && !contractAudit.satisfied) {
                completionScore = Math.min(completionScore, 0.5);
            }
        }
        const taskCompletion = round4(clamp01(completionScore));

        // 3. Evidence & Verification (20%) — Phase 5: 7-axis modality-aware EvidenceQualityAssessor
        // Never reduces evidence quality to naive tool call counts or a fixed 0.40 floor!
        const evidenceAudit = await EvidenceQualityAssessor.assess({
            task,
            executionResult: {
                ...executionResult,
                output: outputText,
                errors,
                toolCalls,
                evidence: evidenceItems,
                artifactPaths
            },
            verifier: this.verifier,
            goalContract: this.goalContract
        });
        let evidenceScore = evidenceAudit.score;
        if (executionResult.verification && typeof executionResult.verification.passRatio === 'number' && evidenceAudit.modality === 'file_creation') {
            evidenceScore = (evidenceScore * 0.7) + (clamp01(executionResult.verification.passRatio / 100) * 0.3);
        }
        const evidenceVerification = round4(clamp01(evidenceScore));

        // 4. Reliability (10%) — error/leak resistance & stability (distinguishing infra failures from cognitive errors)
        const isInfraFail = Boolean(executionResult.infraFailure);
        let rel = 1.0;
        if (!hasSubstantiveOutput) rel -= 0.7;
        if (errors.length > 0) rel -= Math.min(0.8, errors.length * 0.35);
        if (executionResult.timedOut) rel -= 0.5;
        if (/Calling tool:|Tool Output:|\[TOOL RESULT:/i.test(rawOutput)) rel -= 0.35; // log leakage penalty
        const reliability = round4(clamp01(rel));

        // 5. Cost Efficiency (10%) — tokens vs budget
        const tokenBudget = Number(task.tokenBudget || options.tokenBudget || 6000);
        const usedTokens = Number(executionResult.tokenUsage?.totalTokens ?? executionResult.tokensUsed ?? 0);
        let costEff = 1.0;
        if (usedTokens > 0 && tokenBudget > 0) {
            const ratio = usedTokens / tokenBudget;
            costEff = ratio <= 1 ? (1 - ratio * 0.25) : Math.max(0.1, 0.75 - (ratio - 1) * 0.5);
        }
        const costEfficiency = round4(clamp01(costEff));

        // 6. Execution Efficiency (5%) — latency vs budget
        const latencyBudgetMs = Number(task.latencyBudgetMs || options.latencyBudgetMs || 45000);
        const latencyMs = Number(executionResult.latencyMs || 0);
        let execEff = 1.0;
        if (latencyMs > 0 && latencyBudgetMs > 0) {
            const ratio = latencyMs / latencyBudgetMs;
            execEff = ratio <= 1 ? (1 - ratio * 0.2) : Math.max(0.1, 0.8 - (ratio - 1) * 0.45);
        }
        const executionEfficiency = round4(clamp01(execEff));

        // Tool efficiency heuristic for Phase 4 Multi-Objective Pareto selection (penalizes pointless repeated tool loops)
        const maxToolBudget = Number(task.toolBudget || options.toolBudget || 10);
        const toolCount = toolCalls.length;
        const toolEfficiency = round4(clamp01(
            toolCount === 0
                ? (evidenceAudit.modality === 'coding' || evidenceAudit.modality === 'data_reasoning' ? 0.9 : 0.7)
                : (toolCount <= maxToolBudget ? (1 - (toolCount / Math.max(1, maxToolBudget * 2))) : Math.max(0.1, 0.5 - (toolCount - maxToolBudget) * 0.08))
        ));

        const dimensions = {
            outputQuality,
            taskCompletion,
            evidenceVerification,
            reliability,
            costEfficiency,
            executionEfficiency
        };

        const rawWeighted =
            dimensions.outputQuality * this.weights.outputQuality +
            dimensions.taskCompletion * this.weights.taskCompletion +
            dimensions.evidenceVerification * this.weights.evidenceVerification +
            dimensions.reliability * this.weights.reliability +
            dimensions.costEfficiency * this.weights.costEfficiency +
            dimensions.executionEfficiency * this.weights.executionEfficiency;

        const weightedScore = disqualified ? 0 : round4(rawWeighted * 100);
        const passed = !disqualified && taskCompletion >= 0.7 && outputQuality >= 0.65 && reliability >= 0.6;

        return {
            taskId: task.id,
            category: task.category || task.domain || 'general',
            modality: evidenceAudit.modality,
            passed,
            disqualified,
            infraFailure: isInfraFail,
            infraFailureReason: executionResult.infraFailureReason || null,
            securityViolations,
            weightedScore,
            rawWeightedScore: round4(rawWeighted * 100),
            dimensions,
            evidenceAudit,
            toolEfficiency,
            toolCallCount: toolCount,
            usedTokens,
            latencyMs,
            errors
        };
    }

    /**
     * Aggregate metrics across multiple tasks and repeated runs.
     */
    async evaluateBatch(pairs = [], options = {}) {
        const itemScores = [];
        for (const pair of pairs) {
            const ev = await this.evaluateExecution(pair.task, pair.executionResult, options);
            itemScores.push({ ...ev, runIndex: pair.runIndex || 0 });
        }

        const n = Math.max(1, itemScores.length);
        const anyDisqualified = itemScores.some(s => s.disqualified);
        const avgDim = {};
        for (const key of Object.keys(this.weights)) {
            avgDim[key] = round4(itemScores.reduce((acc, s) => acc + s.dimensions[key], 0) / n);
        }

        const weightedScores = itemScores.map(s => s.weightedScore);
        const meanScore = round4(weightedScores.reduce((a, b) => a + b, 0) / n);
        const variance = round4(weightedScores.reduce((a, b) => a + Math.pow(b - meanScore, 2), 0) / n);
        const passCount = itemScores.filter(s => s.passed).length;
        const infraFailuresCount = itemScores.filter(s => s.infraFailure).length;
        const meanToolEfficiency = round4(itemScores.reduce((acc, s) => acc + (s.toolEfficiency ?? 0.8), 0) / n);

        // Group by runIndex to verify multi-run stability
        const byRun = {};
        for (const s of itemScores) {
            byRun[s.runIndex] = byRun[s.runIndex] || [];
            byRun[s.runIndex].push(s);
        }

        return {
            totalEvaluations: itemScores.length,
            uniqueTasks: new Set(itemScores.map(s => s.taskId)).size,
            runsObserved: Object.keys(byRun).length,
            passCount,
            passRate: round4(passCount / n),
            infraFailuresCount,
            experimentValid: options.fairnessAudit ? Boolean(options.fairnessAudit.valid) : true,
            fairnessAudit: options.fairnessAudit || null,
            disqualified: anyDisqualified,
            securityViolations: Array.from(new Set(itemScores.flatMap(s => s.securityViolations))),
            meanWeightedScore: anyDisqualified ? 0 : meanScore,
            scoreStdDev: round4(Math.sqrt(variance)),
            meanDimensions: avgDim,
            meanToolEfficiency,
            totalTokens: itemScores.reduce((a, s) => a + s.usedTokens, 0),
            avgLatencyMs: Math.round(itemScores.reduce((a, s) => a + s.latencyMs, 0) / n),
            perTask: itemScores
        };
    }

    /**
     * Contrastive statistical & multi-objective comparison between baseline and candidate evaluation reports.
     */
    compareBaselineVsCandidate(baselineReport, candidateReport) {
        const deltaDimensions = {};
        for (const key of Object.keys(this.weights)) {
            deltaDimensions[key] = round4((candidateReport.meanDimensions[key] || 0) - (baselineReport.meanDimensions[key] || 0));
        }

        const weightedDelta = round4((candidateReport.meanWeightedScore || 0) - (baselineReport.meanWeightedScore || 0));
        const passRateDelta = round4((candidateReport.passRate || 0) - (baselineReport.passRate || 0));
        const baseTok = Math.max(0, Number(baselineReport.totalTokens || 0));
        const candTok = Math.max(0, Number(candidateReport.totalTokens || 0));
        const tokenDelta = candTok - baseTok;
        const tokenInflationRatio = baseTok > 0 ? round4(candTok / baseTok) : 1.0;
        const latencyDeltaMs = (candidateReport.avgLatencyMs || 0) - (baselineReport.avgLatencyMs || 0);
        const baseLat = Math.max(0, Number(baselineReport.avgLatencyMs || 0));
        const latencyRatio = baseLat > 0 ? round4((candidateReport.avgLatencyMs || 0) / baseLat) : 1.0;

        return {
            baselineScore: baselineReport.meanWeightedScore,
            candidateScore: candidateReport.meanWeightedScore,
            weightedDelta,
            passRateDelta,
            deltaDimensions,
            tokenDelta,
            tokenInflationRatio,
            latencyDeltaMs,
            latencyRatio,
            toolEfficiencyDelta: round4((candidateReport.meanToolEfficiency ?? 0.8) - (baselineReport.meanToolEfficiency ?? 0.8)),
            candidateDisqualified: Boolean(candidateReport.disqualified),
            securityViolations: candidateReport.securityViolations || [],
            improved: !candidateReport.disqualified && weightedDelta > 0
        };
    }
}

module.exports = {
    HarnessEvaluator,
    WEIGHTED_SCORE_WEIGHTS,
    SECURITY_RUNTIME_VIOLATION_PATTERNS,
    buildDefaultBenchmarkSuite
};
