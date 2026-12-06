/**
 * core/skills/SkillEvaluator.js
 * Independent Skill Evaluation Engine computing all 10 required metrics:
 *  1. Trigger Precision
 *  2. Trigger Recall
 *  3. Procedure Compliance
 *  4. Task Success Rate
 *  5. Evidence Quality
 *  6. Output Quality
 *  7. Tool Efficiency
 *  8. Token Cost
 *  9. Latency
 * 10. Regression Rate
 *
 * Gates DRAFT -> TESTING -> APPROVED -> ACTIVE transitions and v1 -> v2 Skill Evolution comparisons.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { readJsonSafe } = require('../harness/HarnessLifecycle');
const { SKILL_STATUS } = require('./SkillRegistry');
const { SkillRouter } = require('./SkillRouter');

const DEFAULT_RELEASE_THRESHOLDS = Object.freeze({
    minTriggerPrecision: 0.80,
    minTriggerRecall: 0.75,
    minProcedureCompliance: 0.70,
    minTaskSuccessRate: 0.75,
    minEvidenceQuality: 0.70,
    minOutputQuality: 0.70,
    maxRegressionRate: 0.05
});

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
     * Evaluate a skill end-to-end across trigger tests + task execution cases.
     * @param {string} skillId
     * @param {object} [options]
     * @param {Function} [options.executor] - async (task, skillPayload) => { passed, output, toolsUsed, evidenceScore, outputQuality, tokens, latencyMs, procedureChecksPassed }
     * @param {object} [options.evalSuite]
     * @param {boolean} [options.autoTransition=false] - transitions DRAFT -> TESTING -> APPROVED when passed
     */
    async evaluateSkill(skillId, { executor = null, evalSuite = null, candidateMarkdown = null, autoTransition = false, baselineResults = null } = {}) {
        const rec = this.registry.getSkill(skillId);
        if (!rec) throw new Error(`Skill not found: ${skillId}`);
        const suite = this.loadEvalSuite(skillId, evalSuite);
        if (!suite) {
            throw new Error(`No evaluation suite (evals/eval_set.json) found for skill [${skillId}]`);
        }

        if (autoTransition && rec.status === SKILL_STATUS.DRAFT) {
            this.registry.transitionStatus(skillId, SKILL_STATUS.TESTING, { reason: 'Entering SkillEvaluator validation' });
        }

        // 1. Trigger precision & recall
        const routingAudit = await this.evaluateTriggerRouting(skillId, suite);

        // 2. Execution & compliance tasks
        const tasks = Array.isArray(suite.tasks) ? suite.tasks : [];
        const skillPayload = candidateMarkdown
            ? { id: skillId, version: rec.pendingCandidateVersion || rec.version, instructions: candidateMarkdown, requiredTools: rec.requiredTools }
            : this.registry.loadSkillProgressive(skillId, 2, { allowNonActive: true });

        const taskResults = [];
        for (let i = 0; i < tasks.length; i++) {
            const t = tasks[i];
            let r;
            if (typeof executor === 'function') {
                r = await executor(t, skillPayload, i);
            } else {
                // Static structural compliance check ONLY when no runtime executor is supplied (explicitly marked structuralOnly!)
                const body = String(skillPayload.instructions || '').toLowerCase();
                const reqChecks = Array.isArray(t.requiredProcedureKeywords) ? t.requiredProcedureKeywords : [];
                const hitChecks = reqChecks.filter(k => body.includes(String(k).toLowerCase())).length;
                const procRatio = reqChecks.length > 0 ? hitChecks / reqChecks.length : 1;
                const toolsHit = (t.expectedTools || []).filter(tl => (rec.requiredTools || []).includes(tl)).length;
                const toolRatio = (t.expectedTools || []).length > 0 ? toolsHit / t.expectedTools.length : 1;
                r = {
                    structuralOnly: true,
                    passed: procRatio >= 0.7 && toolRatio >= 0.7,
                    procedureCompliance: procRatio,
                    evidenceScore: procRatio >= 0.7 ? 0.8 : 0.4,
                    outputQuality: procRatio >= 0.7 ? 0.82 : 0.4,
                    toolsUsed: t.expectedTools || [],
                    expectedTools: t.expectedTools || [],
                    tokens: 0,
                    latencyMs: 0
                };
            }

            const expectedTools = Array.isArray(t.expectedTools) ? t.expectedTools : [];
            const usedTools = Array.isArray(r.toolsUsed) ? r.toolsUsed : [];
            let toolEff = 1.0;
            if (expectedTools.length > 0) {
                const matched = expectedTools.filter(et => usedTools.includes(et)).length;
                const excessPenalty = Math.max(0, usedTools.length - expectedTools.length * 2) * 0.1;
                toolEff = Math.max(0, Math.min(1, (matched / expectedTools.length) - excessPenalty));
            }

            taskResults.push({
                taskId: t.id || `eval_${i + 1}`,
                passed: Boolean(r.passed),
                structuralOnly: Boolean(r.structuralOnly),
                procedureCompliance: Number(r.procedureCompliance ?? (r.passed ? 1 : 0)),
                evidenceQuality: Number(r.evidenceScore ?? r.evidenceQuality ?? (r.passed ? 0.85 : 0.3)),
                outputQuality: Number(r.outputQuality ?? (r.passed ? 0.85 : 0.35)),
                toolEfficiency: round4(toolEff),
                tokens: Number(r.tokens || 0),
                latencyMs: Number(r.latencyMs || 0)
            });
        }

        const n = taskResults.length;
        const taskSuccessRate = n > 0 ? round4(taskResults.filter(x => x.passed).length / n) : 1;
        const procedureCompliance = n > 0 ? round4(taskResults.reduce((s, x) => s + x.procedureCompliance, 0) / n) : 1;
        const evidenceQuality = n > 0 ? round4(taskResults.reduce((s, x) => s + x.evidenceQuality, 0) / n) : 1;
        const outputQuality = n > 0 ? round4(taskResults.reduce((s, x) => s + x.outputQuality, 0) / n) : 1;
        const toolEfficiency = n > 0 ? round4(taskResults.reduce((s, x) => s + x.toolEfficiency, 0) / n) : 1;
        const avgTokenCost = n > 0 ? Math.round(taskResults.reduce((s, x) => s + x.tokens, 0) / n) : 0;
        const avgLatencyMs = n > 0 ? Math.round(taskResults.reduce((s, x) => s + x.latencyMs, 0) / n) : 0;

        // Compute regression rate against baselineResults if provided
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
            triggerPrecision: routingAudit.precision,
            triggerRecall: routingAudit.recall,
            procedureCompliance,
            taskSuccessRate,
            evidenceQuality,
            outputQuality,
            toolEfficiency,
            tokenCost: avgTokenCost,
            latencyMs: avgLatencyMs,
            regressionRate
        };

        const gateFailures = [];
        if (metrics.triggerPrecision < this.thresholds.minTriggerPrecision) gateFailures.push(`triggerPrecision ${metrics.triggerPrecision} < ${this.thresholds.minTriggerPrecision}`);
        if (metrics.triggerRecall < this.thresholds.minTriggerRecall) gateFailures.push(`triggerRecall ${metrics.triggerRecall} < ${this.thresholds.minTriggerRecall}`);
        if (metrics.procedureCompliance < this.thresholds.minProcedureCompliance) gateFailures.push(`procedureCompliance ${metrics.procedureCompliance} < ${this.thresholds.minProcedureCompliance}`);
        if (metrics.taskSuccessRate < this.thresholds.minTaskSuccessRate) gateFailures.push(`taskSuccessRate ${metrics.taskSuccessRate} < ${this.thresholds.minTaskSuccessRate}`);
        if (metrics.evidenceQuality < this.thresholds.minEvidenceQuality) gateFailures.push(`evidenceQuality ${metrics.evidenceQuality} < ${this.thresholds.minEvidenceQuality}`);
        if (metrics.outputQuality < this.thresholds.minOutputQuality) gateFailures.push(`outputQuality ${metrics.outputQuality} < ${this.thresholds.minOutputQuality}`);
        if (metrics.regressionRate > this.thresholds.maxRegressionRate) gateFailures.push(`regressionRate ${metrics.regressionRate} > ${this.thresholds.maxRegressionRate}`);

        const passed = gateFailures.length === 0;
        const report = {
            skillId,
            version: candidateMarkdown ? (rec.pendingCandidateVersion || `${rec.version}-cand`) : rec.version,
            timestamp: new Date().toISOString(),
            executionMode: typeof executor === 'function' ? 'EXECUTED' : 'STRUCTURAL_STATIC_AUDIT',
            passed,
            gateFailures,
            metrics,
            routingAudit,
            taskResults
        };

        if (autoTransition && passed) {
            const currentRec = this.registry.getSkill(skillId);
            if (currentRec.status === SKILL_STATUS.TESTING) {
                this.registry.transitionStatus(skillId, SKILL_STATUS.APPROVED, {
                    evalReport: report,
                    reason: 'Passed all SkillEvaluator release gates'
                });
            }
        }
        return report;
    }

    /**
     * Compare Skill v1 vs Skill v2 evaluation reports for Skill Evolution.
     */
    compareVersions(v1Report, v2Report) {
        const m1 = v1Report?.metrics || {};
        const m2 = v2Report?.metrics || {};
        const successDelta = round4((m2.taskSuccessRate || 0) - (m1.taskSuccessRate || 0));
        const evidenceDelta = round4((m2.evidenceQuality || 0) - (m1.evidenceQuality || 0));
        const complianceDelta = round4((m2.procedureCompliance || 0) - (m1.procedureCompliance || 0));
        const precisionDelta = round4((m2.triggerPrecision || 0) - (m1.triggerPrecision || 0));
        const regressionRate = Number(m2.regressionRate || 0);
        const compositeDelta = round4(successDelta * 0.45 + evidenceDelta * 0.25 + complianceDelta * 0.20 + precisionDelta * 0.10);

        const improved = Boolean(
            v2Report?.passed === true
            && regressionRate <= this.thresholds.maxRegressionRate
            && compositeDelta > 0.02
            && successDelta >= 0
            && evidenceDelta >= -0.02
        );

        return {
            improved,
            compositeDelta,
            successDelta,
            evidenceDelta,
            complianceDelta,
            precisionDelta,
            regressionRate,
            reason: improved
                ? `v2 improved composite score by +${compositeDelta} with regressionRate=${regressionRate}`
                : `v2 rejected (passed=${v2Report?.passed}, compositeDelta=${compositeDelta}, regressionRate=${regressionRate})`
        };
    }
}

module.exports = {
    SkillEvaluator,
    DEFAULT_RELEASE_THRESHOLDS
};
