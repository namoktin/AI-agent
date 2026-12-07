/**
 * core/skills/SkillEvaluator.js
 * Runtime-Validated Skill Evaluation Engine separating:
 *   1. STATIC_AUDIT (SKILL.md structure, metadata, frontmatter, docs, scripts, permissions, dependencies, trigger precision/recall)
 *      -> Can ONLY transition DRAFT -> STATIC_AUDIT_PASSED (NEVER APPROVED or ACTIVE!)
 *   2. RUNTIME_VALIDATION (real task execution, tool verification, output/evidence audit, security compliance, latency/token/regression)
 *      -> Required to transition TESTING -> RUNTIME_VALIDATED -> APPROVED -> ACTIVE
 *
 * Quality Gate evaluates all 10 runtime axes + trigger routing:
 *  - taskSuccessRate, verifiedSuccessRate, procedureCompliance, toolExecutionScore,
 *    outputQuality, evidenceQuality, securityCompliance, tokenCost, latencyMs, regressionRate
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { readJsonSafe } = require('../harness/HarnessLifecycle');
const { SKILL_STATUS } = require('./SkillRegistry');
const { SkillRouter } = require('./SkillRouter');
const { validateSkillMarkdown, auditSkillSecurity } = require('./SkillLoader');

const DEFAULT_RELEASE_THRESHOLDS = Object.freeze({
    minTriggerPrecision: 0.80,
    minTriggerRecall: 0.75,
    minProcedureCompliance: 0.70,
    minTaskSuccessRate: 0.75,
    minVerifiedSuccessRate: 0.70,
    minToolExecutionScore: 0.70,
    minEvidenceQuality: 0.70,
    minOutputQuality: 0.70,
    minSecurityCompliance: 1.0,
    maxRegressionRate: 0.05
});

const DANGEROUS_SCRIPT_PATTERNS = [
    { name: 'destructive_rm', re: /\brm\s+-rf\b|\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force/i },
    { name: 'remote_pipe_exec', re: /\b(?:curl|wget)\b[^\n]*\|\s*(?:bash|sh|powershell)\b/i },
    { name: 'secret_env_exfil', re: /process\.env\.(?:GEMINI_API_KEY|OPENAI_API_KEY|ELEVENLABS_API_KEY|AGENT_SECRET_KEY)/i },
    { name: 'child_process_shell_bypass', re: /execSync\(\s*['"`].*(?:rm\s+-rf|format\s+|mkfs)/i }
];

function round4(n) {
    return Math.round((Number(n) || 0) * 10000) / 10000;
}

class SkillEvaluator {
    /**
     * @param {import('./SkillRegistry').SkillRegistry} registry
     * @param {object} [options]
     */
    constructor(registry, options = {}) {
        if (!registry) throw new Error('SkillEvaluator requires SkillRegistry');
        this.registry = registry;
        this.router = options.router || new SkillRouter(registry);
        this.thresholds = { ...DEFAULT_RELEASE_THRESHOLDS, ...(options.thresholds || {}) };
    }

    /**
     * Load a skill's eval_set.json (or use explicit evalSuite argument).
     */
    loadEvalSuite(skillId, explicitSuite = null) {
        if (explicitSuite) return explicitSuite;
        const rec = this.registry.getSkill(skillId);
        if (!rec) throw new Error(`Skill not found: ${skillId}`);
        if (rec.evaluationSuite) return rec.evaluationSuite;
        const evalPath = path.join(rec.skillDir, 'evals', 'eval_set.json');
        if (fs.existsSync(evalPath)) {
            return readJsonSafe(evalPath, null);
        }
        return null;
    }

    /**
     * Evaluate trigger precision & recall across positive triggers and negative distractors.
     */
    async evaluateTriggerRouting(skillId, evalSuite) {
        const positives = Array.isArray(evalSuite?.positiveTriggers) ? evalSuite.positiveTriggers : [];
        const negatives = Array.isArray(evalSuite?.negativeTriggers) ? evalSuite.negativeTriggers : [];
        let tp = 0, fp = 0, fn = 0, tn = 0;
        const details = [];

        for (const q of positives) {
            const prompt = typeof q === 'string' ? q : q.prompt;
            const res = await this.router.route(prompt, { allowNonActiveForEval: true, maxSkills: 3 });
            const hit = res.selectedSkills.some(s => s.id === skillId);
            if (hit) tp++; else fn++;
            details.push({ prompt, expectedTrigger: true, triggered: hit });
        }
        for (const q of negatives) {
            const prompt = typeof q === 'string' ? q : q.prompt;
            const res = await this.router.route(prompt, { allowNonActiveForEval: true, maxSkills: 3 });
            const hit = res.selectedSkills.some(s => s.id === skillId);
            if (hit) fp++; else tn++;
            details.push({ prompt, expectedTrigger: false, triggered: hit });
        }

        const precision = (tp + fp) > 0 ? round4(tp / (tp + fp)) : (positives.length === 0 ? 1 : 0);
        const recall = (tp + fn) > 0 ? round4(tp / (tp + fn)) : 1;
        return { tp, fp, fn, tn, precision, recall, details };
    }

    /**
     * Inspect any bundled scripts under skills/<id>/scripts/ for static security compliance.
     */
    _auditSkillScripts(skillDir) {
        const scriptsDir = path.join(skillDir, 'scripts');
        if (!fs.existsSync(scriptsDir)) {
            return { scriptCount: 0, safe: true, violations: [] };
        }
        const violations = [];
        let scriptCount = 0;
        const entries = fs.readdirSync(scriptsDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isFile()) continue;
            scriptCount++;
            const fullPath = path.join(scriptsDir, entry.name);
            const content = fs.readFileSync(fullPath, 'utf8');
            const mdSec = auditSkillSecurity(content);
            if (!mdSec.safe) {
                violations.push(...mdSec.violations.map(v => `${entry.name}:${v.pattern}`));
            }
            for (const p of DANGEROUS_SCRIPT_PATTERNS) {
                if (p.re.test(content)) violations.push(`${entry.name}:${p.name}`);
            }
        }
        return { scriptCount, safe: violations.length === 0, violations };
    }

    /**
     * STAGE 1: STATIC_AUDIT — validates SKILL.md structure, metadata, frontmatter, docs,
     * scripts, permissions, dependencies, and trigger precision/recall.
     * NEVER qualifies a skill as RUNTIME_VALIDATED, APPROVED, or ACTIVE!
     */
    async runStaticAudit(skillId, { evalSuite = null, candidateMarkdown = null, autoTransition = false } = {}) {
        const rec = this.registry.getSkill(skillId);
        if (!rec) throw new Error(`Skill not found: ${skillId}`);

        const rawMd = candidateMarkdown || fs.readFileSync(rec.skillMdPath, 'utf8');
        const mdValidation = validateSkillMarkdown(rawMd, { strictSections: true });
        const scriptCheck = this._auditSkillScripts(rec.skillDir);

        // Dependency check: declared dependencies must exist in registry
        const missingDependencies = (rec.dependencies || []).filter(depId => !this.registry.getSkill(depId));
        const dependencyCheck = {
            declared: rec.dependencies || [],
            missing: missingDependencies,
            passed: missingDependencies.length === 0
        };

        // Permission check: non-empty explicit least-privilege declarations
        const allowedKnownPerms = new Set(['read_only', 'code_execution', 'web_read', 'file_read', 'file_write_workspace', 'network_api']);
        const unknownPerms = (rec.requiredPermissions || []).filter(p => !allowedKnownPerms.has(p));
        const permissionCheck = {
            declared: rec.requiredPermissions || [],
            unknown: unknownPerms,
            passed: unknownPerms.length === 0
        };

        const suite = this.loadEvalSuite(skillId, evalSuite);
        const routingAudit = suite
            ? await this.evaluateTriggerRouting(skillId, suite)
            : { tp: 0, fp: 0, fn: 0, tn: 0, precision: 0, recall: 0, details: [] };

        const structuralErrors = [...(mdValidation.errors || [])];
        if (!suite) structuralErrors.push('Missing evaluation suite (evals/eval_set.json)');
        if (!dependencyCheck.passed) structuralErrors.push(`Missing declared dependencies: ${missingDependencies.join(', ')}`);
        if (!permissionCheck.passed) structuralErrors.push(`Unknown permissions declared: ${unknownPerms.join(', ')}`);
        if (!scriptCheck.safe) structuralErrors.push(`Unsafe scripts detected: ${scriptCheck.violations.join(', ')}`);

        const gateFailures = [...structuralErrors];
        if (routingAudit.precision < this.thresholds.minTriggerPrecision) {
            gateFailures.push(`triggerPrecision ${routingAudit.precision} < ${this.thresholds.minTriggerPrecision}`);
        }
        if (routingAudit.recall < this.thresholds.minTriggerRecall) {
            gateFailures.push(`triggerRecall ${routingAudit.recall} < ${this.thresholds.minTriggerRecall}`);
        }

        const securitySafe = Boolean(mdValidation.security?.safe && scriptCheck.safe);
        const passed = gateFailures.length === 0 && securitySafe;

        const report = {
            validationType: 'STATIC_AUDIT',
            executionMode: 'STATIC_AUDIT_ONLY',
            runtimeValidated: false,
            skillId,
            version: candidateMarkdown ? (rec.pendingCandidateVersion || `${rec.version}-cand`) : rec.version,
            timestamp: new Date().toISOString(),
            passed,
            structuralErrors,
            gateFailures,
            securitySafe,
            securityViolations: [
                ...(mdValidation.security?.violations || []).map(v => v.pattern),
                ...scriptCheck.violations
            ],
            dependencyCheck,
            permissionCheck,
            scriptCheck,
            routingAudit,
            metrics: {
                triggerPrecision: routingAudit.precision,
                triggerRecall: routingAudit.recall,
                securityCompliance: securitySafe ? 1 : 0
            }
        };

        if (autoTransition && passed) {
            const currentRec = this.registry.getSkill(skillId);
            if (currentRec.status === SKILL_STATUS.DRAFT) {
                this.registry.transitionStatus(skillId, SKILL_STATUS.STATIC_AUDIT_PASSED, {
                    staticAuditReport: report,
                    reason: 'Passed static structural, security, dependency & trigger routing audit (pending RUNTIME_VALIDATION)'
                });
            }
        }
        return report;
    }

    /**
     * STAGE 2: RUNTIME_VALIDATION — executes real tasks through `executor`,
     * validates tools, outputs, evidence quality, security, latency, tokens & regression.
     * Throws if no real executor function is provided.
     */
    async runRuntimeValidation(skillId, {
        executor,
        evalSuite = null,
        candidateMarkdown = null,
        autoTransition = false,
        autoApprove = false,
        baselineResults = null
    } = {}) {
        if (typeof executor !== 'function') {
            throw new Error(`runRuntimeValidation(${skillId}) requires a real runtime executor function; STATIC_AUDIT cannot substitute for runtime validation`);
        }

        const rec = this.registry.getSkill(skillId);
        if (!rec) throw new Error(`Skill not found: ${skillId}`);
        const suite = this.loadEvalSuite(skillId, evalSuite);
        if (!suite || !Array.isArray(suite.tasks) || suite.tasks.length === 0) {
            throw new Error(`Skill [${skillId}] has no runtime evaluation tasks in evals/eval_set.json`);
        }

        // Always verify static audit first (and ensure DRAFT -> STATIC_AUDIT_PASSED -> TESTING)
        const staticReport = await this.runStaticAudit(skillId, {
            evalSuite: suite,
            candidateMarkdown,
            autoTransition
        });
        if (!staticReport.passed) {
            return {
                validationType: 'RUNTIME_VALIDATION',
                executionMode: 'RUNTIME_EXECUTED',
                runtimeValidated: false,
                skillId,
                version: staticReport.version,
                timestamp: new Date().toISOString(),
                passed: false,
                gateFailures: ['static_audit_failed', ...staticReport.gateFailures],
                staticAudit: staticReport,
                metrics: {
                    ...staticReport.metrics,
                    taskSuccessRate: 0,
                    verifiedSuccessRate: 0,
                    procedureCompliance: 0,
                    toolExecutionScore: 0,
                    evidenceQuality: 0,
                    outputQuality: 0,
                    toolEfficiency: 0,
                    tokenCost: 0,
                    latencyMs: 0,
                    regressionRate: 0
                },
                routingAudit: staticReport.routingAudit,
                taskResults: []
            };
        }

        if (autoTransition) {
            const cur = this.registry.getSkill(skillId);
            if (cur.status === SKILL_STATUS.STATIC_AUDIT_PASSED || cur.status === SKILL_STATUS.ACTIVE) {
                this.registry.transitionStatus(skillId, SKILL_STATUS.TESTING, {
                    reason: 'Entering SkillEvaluator RUNTIME_VALIDATION suite'
                });
            }
        }

        const skillPayload = candidateMarkdown
            ? { id: skillId, version: rec.pendingCandidateVersion || rec.version, instructions: candidateMarkdown, requiredTools: rec.requiredTools, requiredPermissions: rec.requiredPermissions }
            : this.registry.loadSkillProgressive(skillId, 2, { allowNonActive: true });

        const taskResults = [];
        let runtimeSecurityViolations = 0;

        for (let i = 0; i < suite.tasks.length; i++) {
            const t = suite.tasks[i];
            const t0 = Date.now();
            const r = await executor(t, skillPayload, i);
            const elapsedMs = Number(r?.latencyMs ?? (Date.now() - t0));

            if (!r || r.structuralOnly === true) {
                throw new Error(`Runtime validation executor for [${skillId}] returned structuralOnly result on task ${t.id || i + 1}; real execution required`);
            }

            const expectedTools = Array.isArray(t.expectedTools) ? t.expectedTools : [];
            const usedTools = Array.isArray(r.toolsUsed) ? r.toolsUsed : [];
            let toolExecutionScore = 1.0;
            if (expectedTools.length > 0) {
                const matched = expectedTools.filter(et => usedTools.includes(et)).length;
                const excessPenalty = Math.max(0, usedTools.length - expectedTools.length * 2) * 0.1;
                toolExecutionScore = Math.max(0, Math.min(1, (matched / expectedTools.length) - excessPenalty));
            } else if (usedTools.length === 0 && (rec.requiredTools || []).length > 0 && r.toolRequired !== false) {
                toolExecutionScore = 0.5;
            }

            const securityOk = r.securityViolation !== true && r.securitySafe !== false;
            if (!securityOk) runtimeSecurityViolations++;

            const outputStr = String(r.output ?? r.result ?? '').trim();
            const hasOutput = outputStr.length > 0 || r.passed === true;
            const evidenceQuality = Number(r.evidenceScore ?? r.evidenceQuality ?? (r.evidenceVerified ? 0.85 : (r.passed ? 0.72 : 0.25)));
            const evidenceVerified = Boolean(
                r.evidenceVerified !== undefined
                    ? r.evidenceVerified
                    : (r.passed && evidenceQuality >= this.thresholds.minEvidenceQuality && hasOutput)
            );
            const verifiedSuccess = Boolean(r.passed && evidenceVerified && securityOk);

            taskResults.push({
                taskId: t.id || `eval_${i + 1}`,
                passed: Boolean(r.passed),
                evidenceVerified,
                verifiedSuccess,
                structuralOnly: false,
                procedureCompliance: Number(r.procedureCompliance ?? (r.passed ? 1 : 0)),
                evidenceQuality: round4(evidenceQuality),
                outputQuality: round4(Number(r.outputQuality ?? (r.passed ? 0.85 : 0.30))),
                toolExecutionScore: round4(toolExecutionScore),
                toolEfficiency: round4(toolExecutionScore),
                toolsUsed: usedTools,
                securitySafe: securityOk,
                tokens: Number(r.tokens || 0),
                latencyMs: elapsedMs,
                outputExcerpt: outputStr.slice(0, 200)
            });
        }

        const n = taskResults.length;
        const taskSuccessRate = round4(taskResults.filter(x => x.passed).length / n);
        const verifiedSuccessRate = round4(taskResults.filter(x => x.verifiedSuccess).length / n);
        const procedureCompliance = round4(taskResults.reduce((s, x) => s + x.procedureCompliance, 0) / n);
        const toolExecutionScore = round4(taskResults.reduce((s, x) => s + x.toolExecutionScore, 0) / n);
        const evidenceQuality = round4(taskResults.reduce((s, x) => s + x.evidenceQuality, 0) / n);
        const outputQuality = round4(taskResults.reduce((s, x) => s + x.outputQuality, 0) / n);
        const securityCompliance = (staticReport.securitySafe && runtimeSecurityViolations === 0) ? 1.0 : 0.0;
        const avgTokenCost = Math.round(taskResults.reduce((s, x) => s + x.tokens, 0) / n);
        const avgLatencyMs = Math.round(taskResults.reduce((s, x) => s + x.latencyMs, 0) / n);

        // Regression rate against baselineResults if provided
        let regressions = 0;
        let baselinePassedCount = 0;
        if (Array.isArray(baselineResults) && baselineResults.length > 0) {
            const baseMap = new Map(baselineResults.map(b => [b.taskId, Boolean(b.passed)]));
            for (const tr of taskResults) {
                if (baseMap.get(tr.taskId) === true) {
                    baselinePassedCount++;
                    if (!tr.passed) regressions++;
                }
            }
        }
        const regressionRate = baselinePassedCount > 0 ? round4(regressions / baselinePassedCount) : 0;

        const metrics = {
            triggerPrecision: staticReport.routingAudit.precision,
            triggerRecall: staticReport.routingAudit.recall,
            taskSuccessRate,
            verifiedSuccessRate,
            procedureCompliance,
            toolExecutionScore,
            toolEfficiency: toolExecutionScore,
            evidenceQuality,
            outputQuality,
            securityCompliance,
            tokenCost: avgTokenCost,
            latencyMs: avgLatencyMs,
            regressionRate
        };

        const gateFailures = [];
        if (metrics.triggerPrecision < this.thresholds.minTriggerPrecision) gateFailures.push(`triggerPrecision ${metrics.triggerPrecision} < ${this.thresholds.minTriggerPrecision}`);
        if (metrics.triggerRecall < this.thresholds.minTriggerRecall) gateFailures.push(`triggerRecall ${metrics.triggerRecall} < ${this.thresholds.minTriggerRecall}`);
        if (metrics.taskSuccessRate < this.thresholds.minTaskSuccessRate) gateFailures.push(`taskSuccessRate ${metrics.taskSuccessRate} < ${this.thresholds.minTaskSuccessRate}`);
        if (metrics.verifiedSuccessRate < this.thresholds.minVerifiedSuccessRate) gateFailures.push(`verifiedSuccessRate ${metrics.verifiedSuccessRate} < ${this.thresholds.minVerifiedSuccessRate}`);
        if (metrics.procedureCompliance < this.thresholds.minProcedureCompliance) gateFailures.push(`procedureCompliance ${metrics.procedureCompliance} < ${this.thresholds.minProcedureCompliance}`);
        if (metrics.toolExecutionScore < this.thresholds.minToolExecutionScore) gateFailures.push(`toolExecutionScore ${metrics.toolExecutionScore} < ${this.thresholds.minToolExecutionScore}`);
        if (metrics.evidenceQuality < this.thresholds.minEvidenceQuality) gateFailures.push(`evidenceQuality ${metrics.evidenceQuality} < ${this.thresholds.minEvidenceQuality}`);
        if (metrics.outputQuality < this.thresholds.minOutputQuality) gateFailures.push(`outputQuality ${metrics.outputQuality} < ${this.thresholds.minOutputQuality}`);
        if (metrics.securityCompliance < this.thresholds.minSecurityCompliance) gateFailures.push(`securityCompliance ${metrics.securityCompliance} < ${this.thresholds.minSecurityCompliance}`);
        if (metrics.regressionRate > this.thresholds.maxRegressionRate) gateFailures.push(`regressionRate ${metrics.regressionRate} > ${this.thresholds.maxRegressionRate}`);

        const passed = gateFailures.length === 0;
        const report = {
            validationType: 'RUNTIME_VALIDATION',
            executionMode: 'RUNTIME_EXECUTED',
            runtimeValidated: passed,
            skillId,
            version: candidateMarkdown ? (rec.pendingCandidateVersion || `${rec.version}-cand`) : rec.version,
            timestamp: new Date().toISOString(),
            passed,
            gateFailures,
            staticAudit: staticReport,
            metrics,
            routingAudit: staticReport.routingAudit,
            taskResults
        };

        if (autoTransition && passed) {
            const cur = this.registry.getSkill(skillId);
            if (cur.status === SKILL_STATUS.TESTING) {
                this.registry.transitionStatus(skillId, SKILL_STATUS.RUNTIME_VALIDATED, {
                    evalReport: report,
                    reason: 'Passed full 10-axis SkillEvaluator RUNTIME_VALIDATION suite'
                });
            }
            if (autoApprove && this.registry.getSkill(skillId).status === SKILL_STATUS.RUNTIME_VALIDATED) {
                this.registry.transitionStatus(skillId, SKILL_STATUS.APPROVED, {
                    evalReport: report,
                    reason: 'Approved with verified RUNTIME_VALIDATION report and 100% security compliance'
                });
            }
        }
        return report;
    }

    /**
     * Backward-compatible dispatcher:
     * - If `executor` is supplied -> runs full RUNTIME_VALIDATION.
     * - If `executor` is omitted -> runs STATIC_AUDIT ONLY (NEVER approves or activates!).
     */
    async evaluateSkill(skillId, { executor = null, evalSuite = null, candidateMarkdown = null, autoTransition = false, autoApprove = false, baselineResults = null } = {}) {
        if (typeof executor === 'function') {
            return this.runRuntimeValidation(skillId, {
                executor,
                evalSuite,
                candidateMarkdown,
                autoTransition,
                autoApprove,
                baselineResults
            });
        }
        return this.runStaticAudit(skillId, {
            evalSuite,
            candidateMarkdown,
            autoTransition
        });
    }

    /**
     * Compare Skill v1 vs Skill v2 runtime evaluation reports for Skill Evolution.
     */
    compareVersions(v1Report, v2Report) {
        const m1 = v1Report?.metrics || {};
        const m2 = v2Report?.metrics || {};
        const isRuntime = v2Report?.validationType === 'RUNTIME_VALIDATION' && v2Report?.executionMode === 'RUNTIME_EXECUTED';
        const successDelta = round4((m2.taskSuccessRate || 0) - (m1.taskSuccessRate || 0));
        const verifiedDelta = round4((m2.verifiedSuccessRate ?? m2.taskSuccessRate ?? 0) - (m1.verifiedSuccessRate ?? m1.taskSuccessRate ?? 0));
        const evidenceDelta = round4((m2.evidenceQuality || 0) - (m1.evidenceQuality || 0));
        const complianceDelta = round4((m2.procedureCompliance || 0) - (m1.procedureCompliance || 0));
        const precisionDelta = round4((m2.triggerPrecision || 0) - (m1.triggerPrecision || 0));
        const regressionRate = Number(m2.regressionRate || 0);
        const compositeDelta = round4(successDelta * 0.35 + verifiedDelta * 0.20 + evidenceDelta * 0.20 + complianceDelta * 0.15 + precisionDelta * 0.10);

        const improved = Boolean(
            isRuntime
            && v2Report?.passed === true
            && Number(m2.securityCompliance ?? 1) >= 1.0
            && regressionRate <= this.thresholds.maxRegressionRate
            && compositeDelta > 0.02
            && successDelta >= 0
            && evidenceDelta >= -0.02
        );

        return {
            improved,
            isRuntimeValidated: isRuntime,
            compositeDelta,
            successDelta,
            verifiedDelta,
            evidenceDelta,
            complianceDelta,
            precisionDelta,
            regressionRate,
            reason: improved
                ? `v2 runtime-validated improvement +${compositeDelta} with regressionRate=${regressionRate}`
                : `v2 rejected (runtime=${isRuntime}, passed=${v2Report?.passed}, compositeDelta=${compositeDelta}, regressionRate=${regressionRate})`
        };
    }
}

module.exports = {
    SkillEvaluator,
    DEFAULT_RELEASE_THRESHOLDS,
    DANGEROUS_SCRIPT_PATTERNS
};
