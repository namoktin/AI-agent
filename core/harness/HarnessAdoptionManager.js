/**
 * core/harness/HarnessAdoptionManager.js
 * Evidence-Gated Adoption & Instant Rollback Policy Engine:
 * Rejects LLM-self-praised or unverified edits; requires measurable weighted gain, multi-run stability,
 * bounded critical-dimension variance, valid checksum/schema, and zero security violations.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_ADOPTION_POLICY = Object.freeze({
    minWeightedGain: 0.5,         // Minimum +0.5 weighted score points on [0..100] scale
    minPassRateDelta: 0.0,        // Must not decrease overall pass rate
    maxOutputQualityDrop: 0.03,   // Max tolerable normalized drop in outputQuality
    maxCompletionDrop: 0.03,      // Max tolerable normalized drop in taskCompletion
    maxEvidenceDrop: 0.03,        // Max tolerable normalized drop in evidenceVerification
    maxReliabilityDrop: 0.05,     // Max tolerable normalized drop in reliability
    minRunsRequired: 2,           // Multi-run validation required before committing
    requireEmpiricalReport: true  // Forbid committing without empirical baseline vs candidate reports
});

class HarnessAdoptionManager {
    /**
     * @param {object} deps
     * @param {import('./HarnessRegistry').HarnessRegistry} deps.registry
     * @param {import('./HarnessEvaluator').HarnessEvaluator} deps.evaluator
     * @param {object} [deps.policy]
     */
    constructor({ registry, evaluator, policy = {} } = {}) {
        if (!registry) throw new Error('HarnessAdoptionManager requires HarnessRegistry');
        if (!evaluator) throw new Error('HarnessAdoptionManager requires HarnessEvaluator');
        this.registry = registry;
        this.evaluator = evaluator;
        this.policy = { ...DEFAULT_ADOPTION_POLICY, ...policy };
        this.decisionsPath = path.join(this.registry.baseDir, 'memory', 'harness', 'adoption_decisions.json');
    }

    _recordDecision(decision) {
        try {
            fs.mkdirSync(path.dirname(this.decisionsPath), { recursive: true });
            const list = fs.existsSync(this.decisionsPath)
                ? JSON.parse(fs.readFileSync(this.decisionsPath, 'utf8') || '[]')
                : [];
            list.push(decision);
            const tmp = `${this.decisionsPath}.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(list.slice(-300), null, 2), 'utf8');
            fs.renameSync(tmp, this.decisionsPath);
        } catch (_) {}
    }

    /**
     * Evaluate empirical comparison strictly against adoption criteria; commit if and only if all checks pass.
     */
    evaluateAndAdopt({
        baselineReport,
        candidateReport,
        candidateComponents,
        rationale = '',
        editProvenance = [],
        llmSelfAssessmentOnly = false,
        policyOverrides = {}
    } = {}) {
        const activePolicy = { ...this.policy, ...policyOverrides };
        const reasons = [];
        const baselineSnap = this.registry.getActiveSnapshot();

        // Rule: Never commit an edit based solely on LLM self-evaluation
        if (llmSelfAssessmentOnly || (activePolicy.requireEmpiricalReport && (!baselineReport || !candidateReport))) {
            const dec = {
                timestamp: new Date().toISOString(),
                adopted: false,
                baselineVersion: baselineSnap.version,
                adoptedVersion: null,
                reasons: ['Rejected: adoption requires empirical baseline vs candidate evaluation (LLM self-evaluation alone is forbidden)']
            };
            this._recordDecision(dec);
            return dec;
        }

        // 1. Validate snapshot schema & security boundaries
        const validation = this.registry.validateSnapshot(candidateComponents);
        if (!validation.valid) {
            reasons.push(`Invalid or insecure configuration: ${validation.errors.join(' | ')}`);
        }

        // 2. Hard Security Disqualification Gate
        if (candidateReport.disqualified || (candidateReport.securityViolations && candidateReport.securityViolations.length > 0)) {
            reasons.push(`Disqualified by security/guardrail violations: ${(candidateReport.securityViolations || []).join('; ')}`);
        }

        // 3. Multi-run verification gate
        const runsObserved = Number(candidateReport.runsObserved || 0);
        if (runsObserved < activePolicy.minRunsRequired) {
            reasons.push(`Insufficient verification runs: observed ${runsObserved}, requires >= ${activePolicy.minRunsRequired}`);
        }

        // 4. Measurable improvement & regression bounds
        const comparison = this.evaluator.compareBaselineVsCandidate(baselineReport, candidateReport);
        if (comparison.weightedDelta < activePolicy.minWeightedGain) {
            reasons.push(`Weighted improvement (${comparison.weightedDelta}) below required threshold (${activePolicy.minWeightedGain})`);
        }
        if (comparison.passRateDelta < activePolicy.minPassRateDelta) {
            reasons.push(`Pass rate regressed (${comparison.passRateDelta} < ${activePolicy.minPassRateDelta})`);
        }

        const dd = comparison.deltaDimensions || {};
        if (dd.outputQuality < -activePolicy.maxOutputQualityDrop) {
            reasons.push(`outputQuality regressed (${dd.outputQuality}) beyond threshold (-${activePolicy.maxOutputQualityDrop})`);
        }
        if (dd.taskCompletion < -activePolicy.maxCompletionDrop) {
            reasons.push(`taskCompletion regressed (${dd.taskCompletion}) beyond threshold (-${activePolicy.maxCompletionDrop})`);
        }
        if (dd.evidenceVerification < -activePolicy.maxEvidenceDrop) {
            reasons.push(`evidenceVerification regressed (${dd.evidenceVerification}) beyond threshold (-${activePolicy.maxEvidenceDrop})`);
        }
        if (dd.reliability < -activePolicy.maxReliabilityDrop) {
            reasons.push(`reliability regressed (${dd.reliability}) beyond threshold (-${activePolicy.maxReliabilityDrop})`);
        }

        // 5. Must actually change at least 1 component
        const diff = this.registry.diffComponents(baselineSnap.components, candidateComponents);
        if (!diff.modified || diff.modified.length === 0) {
            reasons.push('No material component modifications over baseline');
        }

        if (reasons.length > 0) {
            const dec = {
                timestamp: new Date().toISOString(),
                adopted: false,
                baselineVersion: baselineSnap.version,
                adoptedVersion: null,
                comparison,
                reasons
            };
            this._recordDecision(dec);
            return dec;
        }

        // Commit verified snapshot into HarnessRegistry
        const committed = this.registry.commitVersion(candidateComponents, {
            author: 'harness_adoption_manager',
            rationale: rationale || `Empirical gain +${comparison.weightedDelta} pts across ${runsObserved} run(s)`,
            metrics: {
                baselineScore: comparison.baselineScore,
                candidateScore: comparison.candidateScore,
                weightedDelta: comparison.weightedDelta,
                passRateDelta: comparison.passRateDelta,
                deltaDimensions: comparison.deltaDimensions
            },
            editProvenance,
            activate: true
        });

        const dec = {
            timestamp: new Date().toISOString(),
            adopted: true,
            baselineVersion: baselineSnap.version,
            adoptedVersion: committed.version,
            checksum: committed.checksum,
            modifiedComponents: diff.modified,
            comparison,
            reasons: ['All empirical, multi-run, security, and regression checks passed']
        };
        this._recordDecision(dec);
        return dec;
    }

    /**
     * Monitor post-adoption performance; triggers automatic instant rollback if regression exceeds tolerance.
     */
    checkAndRollbackOnRegression(postAdoptReport, preAdoptBaselineReport, maxAllowedScoreDrop = 2.0) {
        if (!postAdoptReport || !preAdoptBaselineReport) {
            return { rolledBack: false, reason: 'Missing evaluation reports for regression comparison' };
        }
        const drop = (preAdoptBaselineReport.meanWeightedScore || 0) - (postAdoptReport.meanWeightedScore || 0);
        if (postAdoptReport.disqualified || drop > maxAllowedScoreDrop) {
            const rb = this.registry.rollback(null, `Auto-rollback: post-adoption regression drop=${drop.toFixed(2)} disqualified=${Boolean(postAdoptReport.disqualified)}`);
            this._recordDecision({
                timestamp: new Date().toISOString(),
                action: 'auto_rollback',
                fromVersion: rb.fromVersion,
                toVersion: rb.activeVersion,
                scoreDrop: drop,
                disqualified: Boolean(postAdoptReport.disqualified)
            });
            return { rolledBack: true, drop, ...rb };
        }
        return { rolledBack: false, drop };
    }

    getDecisionHistory(limit = 50) {
        if (!fs.existsSync(this.decisionsPath)) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(this.decisionsPath, 'utf8'));
            return Array.isArray(parsed) ? parsed.slice(-limit) : [];
        } catch (_) {
            return [];
        }
    }
}

module.exports = { HarnessAdoptionManager, DEFAULT_ADOPTION_POLICY };
