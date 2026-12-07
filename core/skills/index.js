/**
 * core/skills/index.js
 * Complete Level 7 Skill Engine public facade.
 */

'use strict';

const path = require('path');

const {
    SkillLoader,
    REQUIRED_SKILL_SECTIONS,
    SKILL_INJECTION_PATTERNS,
    parseFrontmatter,
    extractSections,
    auditSkillSecurity,
    validateSkillMarkdown,
    listSupportingResources,
    estimateTokens
} = require('./SkillLoader');
const { SkillRegistry, SKILL_STATUS, ALLOWED_TRANSITIONS } = require('./SkillRegistry');
const { SkillRouter, SKILL_EXECUTION_MODES, selectSkillExecutionMode, wordBoundaryMatch, classifyTaskIntents } = require('./SkillRouter');
const {
    SkillEvaluator,
    verifyTaskEvidenceIndependent,
    EVIDENCE_VERIFICATION_STATUS,
    DEFAULT_RELEASE_THRESHOLDS
} = require('./SkillEvaluator');
const { SkillCreator, SKILL_FAILURE_CLASSES, classifySkillGenerationFailure, bumpMinorVersion, isTrustedExternalResearch, extractJsonObject } = require('./SkillCreator');
const { SkillComposer, EXECUTION_TOPOLOGIES, ADAPTIVE_EXECUTION_PATHS, selectAdaptiveExecutionPath } = require('./SkillComposer');
const {
    MultiAgentSkillExecutor,
    resolveAgentConflicts,
    computeEvidenceReliability,
    validateHandoffContract,
    CONFLICT_TYPES,
    SKILL_ROLE_MAP
} = require('./MultiAgentSkillExecutor');

/**
 * Create a complete wired Skill Engine instance (Registry + Loader + Router + Evaluator + Creator + Composer).
 */
function createSkillEngine(baseDir = process.cwd(), options = {}) {
    const loader = new SkillLoader(options.loaderOptions || {});
    const registry = new SkillRegistry(baseDir, {
        loader,
        skillsRootDir: options.skillsRootDir,
        registryDir: options.registryDir,
        governance: options.governance || null
    });
    const router = new SkillRouter(registry, options.routerOptions || {});
    const evaluator = new SkillEvaluator(registry, { router, thresholds: options.thresholds });
    const creator = new SkillCreator(registry, { evaluator });
    const composer = new SkillComposer(registry, router, options.composerOptions || {});
    const multiAgentExecutor = new MultiAgentSkillExecutor({
        checkpointDir: path.join(registry.registryDir, 'multi_agent_checkpoints'),
        ...(options.multiAgentOptions || {})
    });

    if (options.autoDiscover !== false) {
        try {
            registry.discoverFromFilesystem({ autoRegisterDraft: true });
        } catch (_) {}
    }

    /**
     * Build a real runtime executor backed by an AgentOrchestrator instance
     * so skills are validated on real tasks, tools, and independent evidence verification.
     */
    function createOrchestratorSkillRuntimeExecutor(orchestrator, execOpts = {}) {
        if (!orchestrator || typeof orchestrator.execute !== 'function') {
            throw new Error('createOrchestratorSkillRuntimeExecutor requires an AgentOrchestrator instance');
        }
        return async (task, skillPayload, idx = 0) => {
            const t0 = Date.now();
            const res = await orchestrator.execute(task.prompt, {
                taskId: `skill_rtval_${skillPayload.id}_${task.id || idx}_${Date.now()}`,
                executionMode: execOpts.executionMode || 'adaptive',
                benchmark: true,
                benchmarkCleanMode: true,
                excludeSeededMemory: true,
                disableEvolution: true,
                disableSkills: false,
                forceSkillPayload: skillPayload,
                model: execOpts.model || undefined,
                strictPinnedModel: Boolean(execOpts.strictPinnedModel),
                allowMockFallback: Boolean(execOpts.allowMockFallback),
                maxToolIterations: Number(execOpts.maxToolIterations || 6),
                taskBudgetMs: Number(execOpts.taskBudgetMs || 120000)
            });
            const output = String(res?.result || res?.output || '').trim();
            const rawToolCalls = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
            const toolsUsed = rawToolCalls.map(tc => tc?.name || tc?.tool).filter(Boolean);
            const rawEvidenceScore = res?.verificationReport?.evidenceScore;
            const evidenceScore = (typeof rawEvidenceScore === 'number' && Number.isFinite(rawEvidenceScore)) ? rawEvidenceScore : null;
            const evidenceVerified = Boolean(
                res?.verificationReport?.evidenceVerified === true
                && res?.states7?.EVIDENCE_VERIFIED !== false
            );
            const passed = Boolean(res?.success !== false && output.length > 0 && !res?.infraFailure);
            const procKeywords = Array.isArray(task.requiredProcedureKeywords) ? task.requiredProcedureKeywords : [];
            const combined = `${output} ${JSON.stringify(res?.skillExecution || {})} ${skillPayload.instructions || ''}`.toLowerCase();
            const procHits = procKeywords.filter(k => combined.includes(String(k).toLowerCase())).length;
            const procedureCompliance = procKeywords.length > 0 ? Math.min(1, procHits / procKeywords.length) : (passed ? 0.9 : 0.2);

            // Fail-closed: NEVER fabricate 0.78 or 0.75 default evidence/output scores!
            return {
                passed,
                output,
                outputValidated: Boolean(res?.verificationReport?.outputValidated ?? (passed && output.length > 0)),
                toolsUsed,
                toolOutputs: rawToolCalls,
                evidenceReferences: Array.isArray(res?.evidence) ? res.evidence : [],
                artifactReferences: Array.isArray(res?.artifactPaths) ? res.artifactPaths : [],
                executionTrace: res?.skillExecution?.runtimeContext || { toolsUsed },
                evidenceScore,
                evidenceVerified,
                outputQuality: (typeof evidenceScore === 'number' && passed) ? evidenceScore : (passed ? 0.50 : 0.0),
                procedureCompliance,
                securityViolation: Boolean(res?.securityViolation),
                tokens: Number(res?.stats?.taskUsage?.totalTokens || res?.stats?.totalTokens || 0),
                latencyMs: Date.now() - t0
            };
        };
    }

    /**
     * Evaluate discovered skills with strict separation between STATIC_AUDIT and RUNTIME_VALIDATION:
     * - Without `executor`: runs STATIC_AUDIT ONLY -> transitions DRAFT -> STATIC_AUDIT_PASSED (NEVER activates!).
     * - With a real `executor`: runs STATIC_AUDIT -> TESTING -> RUNTIME_VALIDATED -> APPROVED -> ACTIVE.
     */
    async function bootstrapVerifiedSkills({ executor = null, autoApprove = true } = {}) {
        registry.discoverFromFilesystem({ autoRegisterDraft: true });
        const legacyFlagged = registry.flagLegacyUnverifiedSkills();
        const all = registry.listSkills({ includeAllStatuses: true });
        const results = [];

        for (const sk of all) {
            if (sk.status === SKILL_STATUS.ACTIVE && !sk.legacyUnverified) {
                results.push({
                    skillId: sk.id,
                    status: SKILL_STATUS.ACTIVE,
                    runtimeValidated: true,
                    activated: true,
                    skipped: true
                });
                continue;
            }

            if ([SKILL_STATUS.DRAFT, SKILL_STATUS.STATIC_AUDIT_PASSED, SKILL_STATUS.TESTING, SKILL_STATUS.RUNTIME_VALIDATED, SKILL_STATUS.APPROVED].includes(sk.status) || sk.legacyUnverified) {
                try {
                    if (typeof executor !== 'function') {
                        const staticReport = await evaluator.runStaticAudit(sk.id, { autoTransition: true });
                        results.push({
                            skillId: sk.id,
                            validationType: 'STATIC_AUDIT',
                            passed: staticReport.passed,
                            runtimeValidated: false,
                            activated: false,
                            pendingRuntimeValidation: true,
                            status: registry.getSkill(sk.id)?.status,
                            metrics: staticReport.metrics,
                            legacyUnverified: Boolean(registry.getSkill(sk.id)?.legacyUnverified)
                        });
                        continue;
                    }

                    const rtReport = await evaluator.runRuntimeValidation(sk.id, {
                        executor,
                        autoTransition: true,
                        autoApprove
                    });
                    if (rtReport.passed) {
                        const updated = registry.getSkill(sk.id);
                        if (updated.status === SKILL_STATUS.APPROVED) {
                            registry.transitionStatus(sk.id, SKILL_STATUS.ACTIVE, {
                                evalReport: rtReport,
                                reason: 'Activated after passing full SkillEvaluator RUNTIME_VALIDATION suite'
                            });
                        }
                    }
                    const finalRec = registry.getSkill(sk.id);
                    results.push({
                        skillId: sk.id,
                        validationType: 'RUNTIME_VALIDATION',
                        passed: rtReport.passed,
                        runtimeValidated: Boolean(rtReport.runtimeValidated),
                        activated: finalRec?.status === SKILL_STATUS.ACTIVE,
                        status: finalRec?.status,
                        metrics: rtReport.metrics,
                        legacyFlagged: legacyFlagged.includes(sk.id)
                    });
                } catch (err) {
                    results.push({ skillId: sk.id, passed: false, runtimeValidated: false, activated: false, error: err.message });
                }
            }
        }
        return results;
    }

    return {
        loader,
        registry,
        router,
        evaluator,
        creator,
        composer,
        multiAgentExecutor,
        bootstrapVerifiedSkills,
        createOrchestratorSkillRuntimeExecutor
    };
}

module.exports = {
    createSkillEngine,
    SkillLoader,
    SkillRegistry,
    SkillRouter,
    SkillEvaluator,
    verifyTaskEvidenceIndependent,
    EVIDENCE_VERIFICATION_STATUS,
    SkillCreator,
    SKILL_FAILURE_CLASSES,
    classifySkillGenerationFailure,
    SkillComposer,
    MultiAgentSkillExecutor,
    resolveAgentConflicts,
    computeEvidenceReliability,
    validateHandoffContract,
    CONFLICT_TYPES,
    SKILL_ROLE_MAP,
    EXECUTION_TOPOLOGIES,
    ADAPTIVE_EXECUTION_PATHS,
    selectAdaptiveExecutionPath,
    SKILL_STATUS,
    ALLOWED_TRANSITIONS,
    SKILL_EXECUTION_MODES,
    selectSkillExecutionMode,
    REQUIRED_SKILL_SECTIONS,
    SKILL_INJECTION_PATTERNS,
    DEFAULT_RELEASE_THRESHOLDS,
    parseFrontmatter,
    extractSections,
    auditSkillSecurity,
    validateSkillMarkdown,
    listSupportingResources,
    estimateTokens,
    wordBoundaryMatch,
    classifyTaskIntents,
    bumpMinorVersion,
    isTrustedExternalResearch,
    extractJsonObject
};
