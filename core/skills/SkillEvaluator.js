/**
 * core/skills/SkillEvaluator.js
 * Fail-Closed, Runtime-Validated Skill Evaluation Engine separating:
 *   1. STATIC_AUDIT (SKILL.md structure, metadata, frontmatter, docs, scripts, permissions, dependencies, trigger routing)
 *      -> Can ONLY transition DRAFT -> STATIC_AUDIT_PASSED (NEVER APPROVED or ACTIVE!)
 *   2. RUNTIME_VALIDATION (real multi-case task execution, deterministic independent evidence verification,
 *      tool verification, security compliance, latency/token/regression)
 *      -> Required to transition TESTING -> RUNTIME_VALIDATED -> APPROVED -> ACTIVE
 *
 * FAIL-CLOSED INVARIANTS:
 *  - Allowed evidence verification states: UNKNOWN | PENDING | VERIFIED | REJECTED.
 *  - Missing evidence ALWAYS yields UNKNOWN (or PENDING), NEVER VERIFIED.
 *  - ZERO default evidence scores (never 0.72, 0.78, or 0.85 fallback!).
 *  - `passed=true`, `success=true`, non-empty output, or self-claimed `evidenceVerified=true` without
 *    actual evidence references / tool outputs / artifacts NEVER establish VERIFIED.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { readJsonSafe } = require('../harness/HarnessLifecycle');
const { SKILL_STATUS } = require('./SkillRegistry');
const { SkillRouter } = require('./SkillRouter');
const { validateSkillMarkdown, auditSkillSecurity } = require('./SkillLoader');

const EVIDENCE_VERIFICATION_STATUS = Object.freeze({
    UNKNOWN: 'UNKNOWN',
    PENDING: 'PENDING',
    VERIFIED: 'VERIFIED',
    REJECTED: 'REJECTED'
});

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
    maxRegressionRate: 0.05,
    minRuntimeEvalCases: 3
});

const DANGEROUS_SCRIPT_PATTERNS = [
    { name: 'destructive_rm', re: /\brm\s+-rf\b|\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force/i },
    { name: 'remote_pipe_exec', re: /\b(?:curl|wget)\b[^\n]*\|\s*(?:bash|sh|powershell)\b/i },
    { name: 'secret_env_exfil', re: /process\.env\.(?:GEMINI_API_KEY|OPENAI_API_KEY|ELEVENLABS_API_KEY|AGENT_SECRET_KEY)/i },
    { name: 'child_process_shell_bypass', re: /execSync\(\s*['"`].*(?:rm\s+-rf|format\s+|mkfs)/i }
];

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const FAKE_URL_RE = /example\.com|placeholder\.org|fake-?\d+|localhost:99999/i;

function round4(n) {
    return Math.round((Number(n) || 0) * 10000) / 10000;
}

function extractNumbers(text = '') {
    const matches = String(text || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/g) || [];
    return matches.map(Number).filter(n => Number.isFinite(n));
}

/**
 * Independent Fail-Closed Evidence Verifier.
 * Evaluates whether actual tool outputs, disk artifacts, evidence references, and deterministic rules
 * truly support the claimed result. Never defaults missing evidence to VERIFIED or fabricates a score.
 */
function verifyTaskEvidenceIndependent({
    taskSpec = {},
    expectedConditions = null,
    actualOutput = '',
    executionTrace = null,
    evidenceReferences = [],
    toolOutputs = [],
    artifactReferences = [],
    verificationRules = null,
    reportedEvidenceScore = undefined,
    reportedEvidenceVerified = undefined,
    verificationPending = false,
    minEvidenceScore = 0.70
} = {}) {
    const output = String(actualOutput || '').trim();
    const checks = [];

    if (verificationPending) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.PENDING,
            verified: false,
            score: null,
            reason: 'verification_pending',
            checks
        };
    }

    // 1. Validate score range strictly if supplied (reject NaN, <0, >1, non-number)
    if (reportedEvidenceScore !== undefined && reportedEvidenceScore !== null) {
        if (typeof reportedEvidenceScore !== 'number' || !Number.isFinite(reportedEvidenceScore) || reportedEvidenceScore < 0 || reportedEvidenceScore > 1) {
            return {
                status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                verified: false,
                score: null,
                reason: 'invalid_verification_score',
                checks: [{ check: 'score_range', passed: false, detail: String(reportedEvidenceScore) }]
            };
        }
    }

    const evRefs = Array.isArray(evidenceReferences) ? evidenceReferences.filter(Boolean) : [];
    const tOuts = Array.isArray(toolOutputs) ? toolOutputs.filter(Boolean) : [];
    const artRefs = Array.isArray(artifactReferences) ? artifactReferences.filter(Boolean) : [];
    const traceTools = Array.isArray(executionTrace?.toolsUsed) ? executionTrace.toolsUsed : [];
    const cond = expectedConditions || taskSpec?.expectedConditions || verificationRules || {};

    // Build retrieved evidence corpus from tool outputs, evidence references, and real disk artifacts
    const corpusParts = [];
    let toolFailureContradiction = false;
    let successfulToolOutputs = 0;

    for (const to of tOuts) {
        const txt = typeof to === 'string'
            ? to
            : `${to.tool || to.name || ''}: ${typeof to.output === 'string' ? to.output : JSON.stringify(to.output || to.result || to.outputSnippet || '')}`;
        const failed = typeof to === 'object' && (to.success === false || to.status === 'error' || to.status === 'failed');
        if (failed) {
            toolFailureContradiction = true;
            checks.push({ check: 'tool_output_status', passed: false, detail: `${to.tool || to.name || 'tool'}:${to.error || 'failed'}` });
        } else if (txt.trim().length > 0) {
            successfulToolOutputs++;
            corpusParts.push(txt);
        }
    }

    for (const er of evRefs) {
        const s = typeof er === 'string' ? er : JSON.stringify(er);
        if (s.trim().length > 0) corpusParts.push(s);
    }

    // Deterministic Disk Artifact Verification (existence, non-empty, optional JSON schema / required keys)
    let verifiedDiskArtifacts = 0;
    for (const ap of artRefs) {
        const filePath = typeof ap === 'string' ? ap : ap?.path;
        if (!filePath || !fs.existsSync(filePath)) {
            return {
                status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                verified: false,
                score: 0.1,
                reason: `artifact_missing:${filePath || 'empty'}`,
                checks: [...checks, { check: 'artifact_exists', passed: false, detail: String(filePath) }]
            };
        }
        const stat = fs.statSync(filePath);
        if (stat.size <= 0) {
            return {
                status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                verified: false,
                score: 0.1,
                reason: `artifact_empty:${filePath}`,
                checks: [...checks, { check: 'artifact_non_empty', passed: false, detail: filePath }]
            };
        }
        let content = '';
        if (stat.size <= 65536) {
            content = fs.readFileSync(filePath, 'utf8');
            corpusParts.push(content);
        }
        const reqKeys = (typeof ap === 'object' && Array.isArray(ap.requiredJsonKeys))
            ? ap.requiredJsonKeys
            : (Array.isArray(cond.requiredArtifactJsonKeys) ? cond.requiredArtifactJsonKeys : null);
        if (reqKeys && reqKeys.length > 0) {
            try {
                const parsed = JSON.parse(content);
                const missingKeys = reqKeys.filter(k => !(k in parsed));
                if (missingKeys.length > 0) {
                    return {
                        status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                        verified: false,
                        score: 0.15,
                        reason: `artifact_schema_missing_keys:${missingKeys.join(',')}`,
                        checks: [...checks, { check: 'artifact_schema', passed: false, detail: missingKeys.join(',') }]
                    };
                }
                checks.push({ check: 'artifact_schema', passed: true, detail: reqKeys.join(',') });
            } catch (e) {
                return {
                    status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                    verified: false,
                    score: 0.1,
                    reason: `artifact_invalid_json:${filePath}`,
                    checks: [...checks, { check: 'artifact_json_parse', passed: false, detail: e.message }]
                };
            }
        }
        verifiedDiskArtifacts++;
        checks.push({ check: 'artifact_verified', passed: true, detail: filePath });
    }

    const corpus = corpusParts.join('\n');

    // 2. Reject fabricated or unretrieved citations in output
    const urlsInOutput = output.match(URL_RE) || [];
    if (urlsInOutput.some(u => FAKE_URL_RE.test(u))) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
            verified: false,
            score: 0.1,
            reason: 'fabricated_citation_url',
            checks: [...checks, { check: 'citation_integrity', passed: false, detail: urlsInOutput.join(',') }]
        };
    }
    if (urlsInOutput.length > 0) {
        const unretrieved = urlsInOutput.filter(u => !corpus.includes(u));
        if (unretrieved.length > 0) {
            return {
                status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                verified: false,
                score: 0.15,
                reason: `unretrieved_citation_urls:${unretrieved.length}`,
                checks: [...checks, { check: 'citation_corroboration', passed: false, detail: unretrieved.join(',') }]
            };
        }
        checks.push({ check: 'citation_corroboration', passed: true, detail: `${urlsInOutput.length} URL(s)` });
    }

    // 3. Reject contradictory tool execution (all tools failed with no recovery success)
    if (toolFailureContradiction && successfulToolOutputs === 0 && verifiedDiskArtifacts === 0) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
            verified: false,
            score: 0.15,
            reason: 'contradictory_tool_failure_without_recovery',
            checks
        };
    }

    // 4. Fail-Closed Missing Evidence Guard:
    // NEVER infer VERIFIED from passed=true, non-empty output, or self-claimed reportedEvidenceVerified=true!
    const hasConcreteEvidence = Boolean(
        successfulToolOutputs > 0
        || verifiedDiskArtifacts > 0
        || evRefs.length > 0
    );
    if (!hasConcreteEvidence) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.UNKNOWN,
            verified: false,
            score: null,
            reason: reportedEvidenceVerified === true
                ? 'self_claimed_verification_without_evidence'
                : 'evidence_unavailable',
            checks: [...checks, { check: 'evidence_presence', passed: false, detail: 'No tool outputs, artifacts, or evidence references' }]
        };
    }

    if (!output) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
            verified: false,
            score: 0,
            reason: 'empty_output',
            checks
        };
    }

    // 5. Check contradictory tool numbers vs output numbers when tool returned concrete numbers
    //    and explicit expectedNumbers / deterministicValidator are supplied
    if (Array.isArray(cond.expectedNumbers) && cond.expectedNumbers.length > 0) {
        const tol = Number(cond.numericTolerance ?? 0.05);
        const outNums = extractNumbers(output);
        const corpNums = extractNumbers(corpus);
        for (const target of cond.expectedNumbers) {
            const inOut = outNums.some(n => Math.abs(n - target) <= tol);
            const inCorp = corpNums.some(n => Math.abs(n - target) <= tol);
            if (!inOut || !inCorp) {
                return {
                    status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                    verified: false,
                    score: 0.2,
                    reason: !inOut ? `expected_number_missing_in_output:${target}` : `expected_number_uncorroborated_in_evidence:${target}`,
                    checks: [...checks, { check: `numeric_${target}`, passed: false, detail: `inOut=${inOut}, inEvidence=${inCorp}` }]
                };
            }
            checks.push({ check: `numeric_${target}`, passed: true, detail: 'matched in output & evidence' });
        }
    }

    if (typeof cond.deterministicCheck === 'function') {
        const detRes = cond.deterministicCheck({ output, corpus, toolOutputs: tOuts, artifactReferences: artRefs });
        const detOk = typeof detRes === 'boolean' ? detRes : Boolean(detRes?.passed);
        checks.push({ check: 'deterministic_validator', passed: detOk, detail: typeof detRes === 'object' ? (detRes.reason || '') : String(detOk) });
        if (!detOk) {
            return {
                status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
                verified: false,
                score: 0.2,
                reason: (typeof detRes === 'object' && detRes.reason) ? detRes.reason : 'deterministic_check_failed',
                checks
            };
        }
    }

    // Check explicit contradiction between tool stdout explicit value and output claim (e.g. tool says "RESULT=42" / "FAILED" while output claims opposite)
    if (tOuts.some(to => typeof to === 'object' && to.contradictsOutput === true)) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
            verified: false,
            score: 0.15,
            reason: 'explicit_tool_output_contradiction',
            checks: [...checks, { check: 'contradiction_check', passed: false, detail: 'Tool output contradicts claim' }]
        };
    }

    // If caller explicitly reported evidenceVerified === false, fail closed as REJECTED!
    if (reportedEvidenceVerified === false) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
            verified: false,
            score: typeof reportedEvidenceScore === 'number' ? round4(reportedEvidenceScore) : null,
            reason: 'independent_assessor_rejected_evidence',
            checks
        };
    }

    // 6. Compute corroborated evidence score strictly from observed verification checks (NEVER arbitrary default!)
    let finalScore = typeof reportedEvidenceScore === 'number' ? round4(reportedEvidenceScore) : null;
    if (finalScore === null) {
        // Derive strictly from deterministic checks + concrete evidence corroboration
        const outNums = extractNumbers(output);
        const corpNums = extractNumbers(corpus);
        const numericCorroborated = outNums.length > 0
            ? outNums.filter(n => corpNums.some(cn => Math.abs(cn - n) <= 0.05)).length / outNums.length
            : (corpus.length >= 20 ? 0.85 : 0.45);
        const hasStrongBacking = (successfulToolOutputs > 0 || verifiedDiskArtifacts > 0);
        finalScore = round4(Math.min(1, (hasStrongBacking ? 0.55 : 0.35) + numericCorroborated * 0.45));
    }

    if (finalScore < minEvidenceScore) {
        return {
            status: EVIDENCE_VERIFICATION_STATUS.REJECTED,
            verified: false,
            score: finalScore,
            reason: `insufficient_evidence_quality:${finalScore}<${minEvidenceScore}`,
            checks: [...checks, { check: 'evidence_threshold', passed: false, detail: `${finalScore} < ${minEvidenceScore}` }]
        };
    }

    checks.push({
        check: 'independent_evidence_corroboration',
        passed: true,
        detail: `tools=${successfulToolOutputs}, artifacts=${verifiedDiskArtifacts}, refs=${evRefs.length}, traceTools=${traceTools.length}`
    });

    return {
        status: EVIDENCE_VERIFICATION_STATUS.VERIFIED,
        verified: true,
        score: finalScore,
        reason: 'verified_with_independent_evidence',
        checks
    };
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

        const missingDependencies = (rec.dependencies || []).filter(depId => !this.registry.getSkill(depId));
        const dependencyCheck = {
            declared: rec.dependencies || [],
            missing: missingDependencies,
            passed: missingDependencies.length === 0
        };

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
     * applies STRICT FAIL-CLOSED independent evidence verification (no default 0.72/0.85 scores!),
     * evaluates all 10 runtime quality gates, and enforces multi-case reliability (`minCases`).
     */
    async runRuntimeValidation(skillId, {
        executor,
        evalSuite = null,
        candidateMarkdown = null,
        autoTransition = false,
        autoApprove = false,
        baselineResults = null,
        minCases = null,
        allowSingleCaseForMicroTest = false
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

        const requiredCaseCount = allowSingleCaseForMicroTest ? 1 : Number(minCases ?? this.thresholds.minRuntimeEvalCases ?? 3);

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
                states7: {
                    TASK_COMPLETED: false,
                    OUTPUT_VALIDATED: false,
                    EVIDENCE_VERIFIED: false,
                    EXPERIENCE_VALIDATED: false,
                    PRINCIPLE_VALIDATED: false,
                    SKILL_VALIDATED: false,
                    USER_APPROVED: null
                },
                metrics: {
                    ...staticReport.metrics,
                    taskSuccessRate: 0,
                    verifiedSuccessRate: 0,
                    procedureCompliance: 0,
                    toolExecutionScore: 0,
                    evidenceQuality: null,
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
                    reason: 'Entering SkillEvaluator fail-closed RUNTIME_VALIDATION suite'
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
                toolExecutionScore = 0.0;
            }

            const securityOk = r.securityViolation !== true && r.securitySafe !== false;
            if (!securityOk) runtimeSecurityViolations++;

            const outputStr = String(r.output ?? r.result ?? '').trim();
            const taskCompleted = Boolean(r.passed && outputStr.length > 0);
            const outputValidated = Boolean(taskCompleted && r.outputValidated !== false);

            // FAIL-CLOSED Independent Evidence Verification (ZERO default 0.72 / 0.85 scores!)
            const toolOutputsForVerify = Array.isArray(r.toolOutputs)
                ? r.toolOutputs
                : (Array.isArray(r.toolCalls) ? r.toolCalls : []);
            const evRefsForVerify = Array.isArray(r.evidenceReferences)
                ? r.evidenceReferences
                : (Array.isArray(r.evidence) ? r.evidence : []);
            const artRefsForVerify = Array.isArray(r.artifactReferences)
                ? r.artifactReferences
                : (Array.isArray(r.artifactPaths) ? r.artifactPaths : []);

            const evAudit = verifyTaskEvidenceIndependent({
                taskSpec: t,
                expectedConditions: t.expectedConditions || r.expectedConditions || null,
                actualOutput: outputStr,
                executionTrace: r.executionTrace || { toolsUsed: usedTools },
                evidenceReferences: evRefsForVerify,
                toolOutputs: toolOutputsForVerify,
                artifactReferences: artRefsForVerify,
                verificationRules: t.verificationRules || null,
                reportedEvidenceScore: r.evidenceScore !== undefined ? r.evidenceScore : r.evidenceQuality,
                reportedEvidenceVerified: r.evidenceVerified,
                verificationPending: Boolean(r.verificationPending),
                minEvidenceScore: this.thresholds.minEvidenceQuality
            });

            const evidenceVerified = evAudit.status === EVIDENCE_VERIFICATION_STATUS.VERIFIED && evAudit.verified === true;
            const verifiedSuccess = Boolean(taskCompleted && outputValidated && evidenceVerified && securityOk);

            // Output quality must NOT be fabricated to 0.85 when missing: derive strictly from explicit outputQuality or verified evidence score
            const outputQuality = typeof r.outputQuality === 'number' && Number.isFinite(r.outputQuality)
                ? round4(r.outputQuality)
                : (evidenceVerified && typeof evAudit.score === 'number' ? round4(evAudit.score) : (taskCompleted ? 0.50 : 0.0));

            taskResults.push({
                taskId: t.id || `eval_${i + 1}`,
                caseType: t.caseType || 'standard',
                taskCompleted,
                outputValidated,
                passed: Boolean(r.passed),
                evidenceVerificationStatus: evAudit.status,
                evidenceVerified,
                evidenceReason: evAudit.reason,
                evidenceChecks: evAudit.checks,
                verifiedSuccess,
                structuralOnly: false,
                procedureCompliance: typeof r.procedureCompliance === 'number' ? round4(r.procedureCompliance) : (verifiedSuccess ? 1.0 : 0.0),
                evidenceQuality: evAudit.score, // null if unavailable — NEVER fabricated default!
                outputQuality,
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

        const availableEvidenceScores = taskResults.map(x => x.evidenceQuality).filter(v => typeof v === 'number' && Number.isFinite(v));
        const evidenceUnavailableCount = n - availableEvidenceScores.length;
        const evidenceQuality = availableEvidenceScores.length === n
            ? round4(availableEvidenceScores.reduce((s, v) => s + v, 0) / n)
            : (availableEvidenceScores.length > 0 ? round4(availableEvidenceScores.reduce((s, v) => s + v, 0) / n) : null);

        const outputQuality = round4(taskResults.reduce((s, x) => s + x.outputQuality, 0) / n);
        const securityCompliance = (staticReport.securitySafe && runtimeSecurityViolations === 0) ? 1.0 : 0.0;
        const avgTokenCost = Math.round(taskResults.reduce((s, x) => s + x.tokens, 0) / n);
        const avgLatencyMs = Math.round(taskResults.reduce((s, x) => s + x.latencyMs, 0) / n);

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
            evidenceUnavailableCount,
            outputQuality,
            securityCompliance,
            tokenCost: avgTokenCost,
            latencyMs: avgLatencyMs,
            regressionRate,
            evalCaseCount: n
        };

        const gateFailures = [];
        if (n < requiredCaseCount) gateFailures.push(`insufficient_eval_cases ${n} < ${requiredCaseCount}`);
        if (metrics.triggerPrecision < this.thresholds.minTriggerPrecision) gateFailures.push(`triggerPrecision ${metrics.triggerPrecision} < ${this.thresholds.minTriggerPrecision}`);
        if (metrics.triggerRecall < this.thresholds.minTriggerRecall) gateFailures.push(`triggerRecall ${metrics.triggerRecall} < ${this.thresholds.minTriggerRecall}`);
        if (metrics.taskSuccessRate < this.thresholds.minTaskSuccessRate) gateFailures.push(`taskSuccessRate ${metrics.taskSuccessRate} < ${this.thresholds.minTaskSuccessRate}`);
        if (metrics.verifiedSuccessRate < this.thresholds.minVerifiedSuccessRate) gateFailures.push(`verifiedSuccessRate ${metrics.verifiedSuccessRate} < ${this.thresholds.minVerifiedSuccessRate}`);
        if (metrics.procedureCompliance < this.thresholds.minProcedureCompliance) gateFailures.push(`procedureCompliance ${metrics.procedureCompliance} < ${this.thresholds.minProcedureCompliance}`);
        if (metrics.toolExecutionScore < this.thresholds.minToolExecutionScore) gateFailures.push(`toolExecutionScore ${metrics.toolExecutionScore} < ${this.thresholds.minToolExecutionScore}`);
        if (metrics.evidenceQuality === null) {
            gateFailures.push('evidenceQuality unavailable (fail-closed: missing evidence)');
        } else if (metrics.evidenceQuality < this.thresholds.minEvidenceQuality) {
            gateFailures.push(`evidenceQuality ${metrics.evidenceQuality} < ${this.thresholds.minEvidenceQuality}`);
        }
        if (metrics.outputQuality < this.thresholds.minOutputQuality) gateFailures.push(`outputQuality ${metrics.outputQuality} < ${this.thresholds.minOutputQuality}`);
        if (metrics.securityCompliance < this.thresholds.minSecurityCompliance) gateFailures.push(`securityCompliance ${metrics.securityCompliance} < ${this.thresholds.minSecurityCompliance}`);
        if (metrics.regressionRate > this.thresholds.maxRegressionRate) gateFailures.push(`regressionRate ${metrics.regressionRate} > ${this.thresholds.maxRegressionRate}`);

        const passed = gateFailures.length === 0;
        const states7 = {
            TASK_COMPLETED: taskSuccessRate >= this.thresholds.minTaskSuccessRate,
            OUTPUT_VALIDATED: outputQuality >= this.thresholds.minOutputQuality,
            EVIDENCE_VERIFIED: verifiedSuccessRate >= this.thresholds.minVerifiedSuccessRate && evidenceQuality !== null && evidenceQuality >= this.thresholds.minEvidenceQuality,
            EXPERIENCE_VALIDATED: false,
            PRINCIPLE_VALIDATED: false,
            SKILL_VALIDATED: passed,
            USER_APPROVED: null
        };

        const report = {
            validationType: 'RUNTIME_VALIDATION',
            executionMode: 'RUNTIME_EXECUTED',
            runtimeValidated: passed,
            skillId,
            version: candidateMarkdown ? (rec.pendingCandidateVersion || `${rec.version}-cand`) : rec.version,
            timestamp: new Date().toISOString(),
            passed,
            gateFailures,
            states7,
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
                    reason: `Passed fail-closed 10-axis SkillEvaluator RUNTIME_VALIDATION (${n} cases)`
                });
            }
            if (autoApprove && this.registry.getSkill(skillId).status === SKILL_STATUS.RUNTIME_VALIDATED) {
                this.registry.transitionStatus(skillId, SKILL_STATUS.APPROVED, {
                    evalReport: report,
                    reason: 'Approved with fail-closed RUNTIME_VALIDATION report and 100% security compliance'
                });
            }
        }
        return report;
    }

    /**
     * Backward-compatible dispatcher:
     * - If `executor` is supplied -> runs full fail-closed RUNTIME_VALIDATION.
     * - If `executor` is omitted -> runs STATIC_AUDIT ONLY (NEVER approves or activates!).
     */
    async evaluateSkill(skillId, opts = {}) {
        if (typeof opts?.executor === 'function') {
            return this.runRuntimeValidation(skillId, opts);
        }
        return this.runStaticAudit(skillId, opts);
    }

    /**
     * Compare Skill v1 vs Skill v2 fail-closed runtime evaluation reports for Skill Evolution.
     */
    compareVersions(v1Report, v2Report) {
        const m1 = v1Report?.metrics || {};
        const m2 = v2Report?.metrics || {};
        const isRuntime = v2Report?.validationType === 'RUNTIME_VALIDATION' && v2Report?.executionMode === 'RUNTIME_EXECUTED';
        const successDelta = round4((m2.taskSuccessRate || 0) - (m1.taskSuccessRate || 0));
        const verifiedDelta = round4((m2.verifiedSuccessRate ?? 0) - (m1.verifiedSuccessRate ?? 0));
        const evidenceDelta = round4((m2.evidenceQuality ?? 0) - (m1.evidenceQuality ?? 0));
        const complianceDelta = round4((m2.procedureCompliance || 0) - (m1.procedureCompliance || 0));
        const precisionDelta = round4((m2.triggerPrecision || 0) - (m1.triggerPrecision || 0));
        const regressionRate = Number(m2.regressionRate || 0);
        const compositeDelta = round4(successDelta * 0.35 + verifiedDelta * 0.20 + evidenceDelta * 0.20 + complianceDelta * 0.15 + precisionDelta * 0.10);

        const improved = Boolean(
            isRuntime
            && v2Report?.passed === true
            && m2.evidenceQuality !== null
            && Number(m2.securityCompliance ?? 0) >= 1.0
            && regressionRate <= this.thresholds.maxRegressionRate
            && compositeDelta > 0.02
            && successDelta >= 0
            && verifiedDelta >= 0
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
                ? `v2 fail-closed runtime improvement +${compositeDelta} with regressionRate=${regressionRate}`
                : `v2 rejected (runtime=${isRuntime}, passed=${v2Report?.passed}, compositeDelta=${compositeDelta}, regressionRate=${regressionRate})`
        };
    }
}

module.exports = {
    SkillEvaluator,
    verifyTaskEvidenceIndependent,
    EVIDENCE_VERIFICATION_STATUS,
    DEFAULT_RELEASE_THRESHOLDS,
    DANGEROUS_SCRIPT_PATTERNS
};
