/**
 * core/evolution/SelfEvolutionLoop.js
 * Unified Closed-Loop Generalist Self-Evolving Engine:
 *   OBSERVE -> PLAN -> EXECUTE -> VERIFY -> REFLECT -> EXTRACT EXPERIENCE ->
 *   UPDATE MEMORY -> EVALUATE -> OPTIMIZE -> LEARN -> REUSE
 *
 * Enforces:
 *  - Orthogonal 4-state verification: { taskCompleted, outputValidated, evidenceVerified, userApproved }
 *  - Hallucination, Claim-Evidence mismatch, Contradiction & False-Success detection
 *  - Strict separation across Tier 1 (Knowledge), Tier 2 (Strategy), Tier 3 (Governed Config), Tier 4 (Forbidden Source Rewrite)
 *  - Bounded execution & zero self-amplifying infinite optimization loops
 */

'use strict';

const { EvidenceQualityAssessor } = require('../harness/EvidenceQualityAssessor');
const { UniversalOutputValidator } = require('../../utils/UniversalOutputValidator');
const { VERIFICATION_STATES } = require('../harness/HarnessLifecycle');
const { MUTATION_TIERS } = require('./SecurityGovernance');

class SelfEvolutionLoop {
    constructor({
        memorySystem,
        cognitiveAdapter,
        metaLearning,
        workManager,
        recoveryRouter,
        governance,
        harnessOptimizer = null,
        verifier = null
    } = {}) {
        if (!memorySystem || !cognitiveAdapter || !metaLearning || !workManager) {
            throw new Error('SelfEvolutionLoop requires memorySystem, cognitiveAdapter, metaLearning, and workManager');
        }
        this.memory = memorySystem;
        this.cognition = cognitiveAdapter;
        this.metaLearning = metaLearning;
        this.workManager = workManager;
        this.recoveryRouter = recoveryRouter || null;
        this.governance = governance || null;
        this.harnessOptimizer = harnessOptimizer;
        this.verifier = verifier;
        this._activeLoops = new Set();
    }

    /**
     * OBSERVE + PLAN + PREDICT + WORK REGISTRATION before task execution.
     */
    prepareTaskExecution({ taskId, userRequest, context = {} } = {}) {
        const id = String(taskId || `evo_${Date.now()}`);
        const features = this.metaLearning.extractTaskFeatures(userRequest, context);
        const memoryMode = String(context.memoryMode || '').toUpperCase();
        const isCleanBenchmark = Boolean(
            context.cleanSelfLearning
            || context.benchmarkCleanMode
            || context.excludeSeededMemory
            || context.benchmark
        );
        const retrieved = this.memory.retrieveContextForTask(userRequest, {
            domain: features.domain,
            structuralSchema: features.structuralSchema,
            limit: Number(context.memoryRetrievalLimit || 5),
            cleanSlate: memoryMode === 'NO_MEMORY',
            benchmarkCleanMode: memoryMode === 'PRE_SEEDED_CONTROL' ? false : isCleanBenchmark,
            trackRetrieval: true
        });
        const strategyPlan = this.metaLearning.selectStrategy(userRequest, context, retrieved);
        const prediction = this.cognition.predictOutcome({
            features,
            strategy: strategyPlan.strategyConfig,
            retrievedContext: retrieved
        });

        const wm = this.memory.createWorkingMemory({
            taskId: id,
            sessionId: context.sessionId || null,
            goal: userRequest,
            features,
            plan: {
                selectedStrategy: strategyPlan.selectedStrategy,
                recommendedTools: strategyPlan.recommendedTools
            }
        });
        this.memory.updateWorkingMemory(id, { predictions: prediction });

        const workRecord = this.workManager.registerWork({
            workId: id,
            parentWorkId: context.parentWorkId || null,
            goal: userRequest,
            agentRole: context.agentRole || 'developer',
            strategy: strategyPlan.selectedStrategy,
            stallTimeoutMs: context.taskBudgetMs || features.timeoutMs
        });

        return {
            taskId: id,
            features,
            retrievedContext: retrieved,
            strategyPlan,
            prediction,
            workingMemory: wm,
            workRecord
        };
    }

    /**
     * Format clean, injection-free memory & meta-learning guidance for agent prompt augmentation.
     * Supports `options.compactWithActiveSkill` so verified memory complements an active Skill
     * without duplicating procedures or overflowing lightweight model context budgets.
     */
    buildPromptGuidance(prepResult = {}, options = {}) {
        if (!prepResult || !prepResult.strategyPlan) return '';
        const compact = Boolean(options.compactWithActiveSkill);
        const sections = [];
        const { strategyPlan, retrievedContext = {} } = prepResult;

        if (strategyPlan.transferPrinciples?.length > 0) {
            const maxPrinciples = compact ? 2 : 4;
            sections.push('[META-LEARNING TRANSFER PRINCIPLES & PROTOCOLS]:\n' +
                strategyPlan.transferPrinciples.slice(0, maxPrinciples).map(p => {
                    const wf = Array.isArray(p.workflowSteps) && p.workflowSteps.length > 0
                        ? ` | Workflow: [${p.workflowSteps.slice(0, compact ? 3 : 4).join(' -> ')}]`
                        : '';
                    const principleText = compact ? String(p.actionPrinciple || '').slice(0, 150) : p.actionPrinciple;
                    const avoidText = compact ? String(p.failureAvoidance || '').slice(0, 90) : p.failureAvoidance;
                    return `- [${p.structuralSchema || p.modality}|conf=${p.confidence}] ${principleText}${wf} (Avoid: ${avoidText})`;
                }).join('\n'));
        }

        if (!compact) {
            const verifiedProc = (retrievedContext.proceduralStrategies || []).filter(p => p.verified && Array.isArray(p.steps) && p.steps.length > 0).slice(0, 2);
            if (verifiedProc.length > 0) {
                sections.push('[LEARNED PROCEDURAL WORKFLOWS]:\n' +
                    verifiedProc.map(p => `- Strategy=${p.name} (${p.domain}): ${p.steps.slice(0, 4).join(' -> ')}`).join('\n'));
            }

            const verifiedSem = (retrievedContext.semanticKnowledge || []).filter(s => s.verified).slice(0, 3);
            if (verifiedSem.length > 0) {
                sections.push('[VERIFIED SEMANTIC KNOWLEDGE]:\n' +
                    verifiedSem.map(s => `- ${s.statement}`).join('\n'));
            }
        }

        const goodEpisodes = (strategyPlan.applicableEpisodes || []).filter(e => e.lesson && e.verified).slice(0, compact ? 1 : 3);
        if (goodEpisodes.length > 0) {
            sections.push('[RELEVANT VERIFIED EPISODES]:\n' +
                goodEpisodes.map(e => `- [${e.structuralSchema || e.domain}] Task: ${e.goal.slice(0, compact ? 65 : 90)} -> Lesson: ${String(e.abstractRule || e.lesson).slice(0, compact ? 120 : 180)}`).join('\n'));
        }

        if (!compact && strategyPlan.rejectedStaleOrMismatched?.length > 0) {
            sections.push('[NEGATIVE APPLICABILITY CAVEAT]: Skip previously mismatched shortcuts (' +
                strategyPlan.rejectedStaleOrMismatched.map(c => c.warnings.join(',')).slice(0, 2).join('; ') + ').');
        }

        if (sections.length > 0) {
            sections.push(
                compact
                    ? '[GUIDANCE CONSTRAINT]: Apply ONLY high-level methodology & verification habits; NEVER copy past task filters/formulas; execute every explicitly requested tool step.'
                    : '[GUIDANCE APPLICATION CONSTRAINT]:\n' +
                      '- Apply ONLY high-level methodology, planning structure, and verification habits from retrieved experience.\n' +
                      '- NEVER copy task-specific row filters (such as status=="OK"), column assumptions, hardcoded formulas, or cutoff rules from past tasks unless explicitly stated in the CURRENT prompt.\n' +
                      '- If the current prompt explicitly names a tool sequence to attempt (e.g., "Try READ_FILE on ..."), invoke every explicitly named tool step rather than shortcutting around it.'
            );
        }

        const joined = sections.join('\n\n');
        if (compact && joined.length > 950) {
            return `${joined.slice(0, 950)}\n[...memory guidance compacted]`;
        }
        return joined;
    }

    /**
     * Build strict 4-state Verification & Evidence Audit differentiating:
     *   taskCompleted | outputValidated | evidenceVerified | userApproved
     */
    async verifyExecutionOutcome({ userRequest, result = {}, features = {}, context = {} } = {}) {
        const outputText = String(result?.result || result?.output || '').trim();
        const isBenchmark = Boolean(context?.benchmark || /FINAL ANSWER:/i.test(userRequest || ''));

        const taskCompleted = Boolean(
            outputText.length > 0
            && result?.success !== false
            && !result?.error
            && result?.status !== 'FAILED'
            && result?.status !== 'WAITING_APPROVAL'
            && result?.status !== 'WAITING_CREDENTIALS'
        );

        // Layer 2: Output Validation (formatting, non-refusal, no leak)
        const san = UniversalOutputValidator.sanitize(outputText, { isBenchmark });
        const hasRefusal = /\b(?:unable to determine|insufficient information|cannot be determined|cannot fulfill|i cannot verify|không thể trả lời|tôi không thể)\b/i.test(outputText);
        const outputValidated = Boolean(
            taskCompleted
            && san.result
            && san.result.trim().length > 0
            && !hasRefusal
            && !/\[TOOL (?:RESULT|FILE):/i.test(outputText)
        );

        // Layer 3: Independent Evidence Verification via 7-axis EvidenceQualityAssessor
        const evidenceReport = await EvidenceQualityAssessor.assess({
            task: {
                prompt: userRequest,
                domain: features.domain || 'general',
                modality: features.modality,
                requireEvidence: Boolean(features.requiresEvidence),
                requiredGrounding: Boolean(features.externalLookupNeed),
                requiresCodeBlock: features.modality === 'coding',
                requireArtifactOnDisk: features.fileArtifactNeed
            },
            executionResult: {
                success: taskCompleted,
                output: outputText,
                errors: result?.error ? [result.error] : (Array.isArray(result?.errors) ? result.errors : []),
                toolCalls: Array.isArray(result?.toolCalls) ? result.toolCalls : [],
                evidence: Array.isArray(result?.evidence) ? result.evidence : [],
                artifactPaths: Array.isArray(result?.artifactPaths) ? result.artifactPaths : [],
                baseDir: this.memory?.baseDir || null,
                infraFailure: Boolean(result?.infraFailure)
            },
            verifier: this.verifier
        });

        const evidenceRequired = Boolean(features.requiresEvidence || context?.requireEvidence);
        const isSimpleKnowledgeNoCitation = Boolean(
            result?.mode === 'simple_fast_path'
            || (
                !evidenceRequired
                && String(result?.mode || '').toLowerCase() === 'fast'
                && (evidenceReport.claimAnalysis?.contradictedClaims || 0) === 0
                && (evidenceReport.claimAnalysis?.unretrievedCitationsCount || 0) === 0
            )
        );
        let evidenceVerified = false;
        let verificationStatus = VERIFICATION_STATES.UNKNOWN;

        if (!taskCompleted || !outputValidated) {
            evidenceVerified = false;
            verificationStatus = result?.error || result?.success === false ? VERIFICATION_STATES.FAILED : VERIFICATION_STATES.UNKNOWN;
        } else if (isSimpleKnowledgeNoCitation) {
            // Simple general-knowledge answers do not require external citations — do NOT fail or mark UNKNOWN!
            verificationStatus = VERIFICATION_STATES.NOT_REQUIRED;
            evidenceVerified = true;
        } else if (evidenceReport.verified && (!result?.verification || result.verification.passed !== false)) {
            evidenceVerified = true;
            verificationStatus = VERIFICATION_STATES.VERIFIED;
        } else if (result?.verification && (result.verification.passed === false || result.verification.verified === false)) {
            evidenceVerified = false;
            verificationStatus = VERIFICATION_STATES.FAILED;
        } else if (!evidenceReport.verified && evidenceRequired) {
            evidenceVerified = false;
            verificationStatus = evidenceReport.claimAnalysis?.contradictedClaims > 0 || evidenceReport.claimAnalysis?.unretrievedCitationsCount > 0
                ? VERIFICATION_STATES.FAILED
                : VERIFICATION_STATES.UNKNOWN;
        } else {
            evidenceVerified = Boolean(evidenceReport.verified);
            verificationStatus = evidenceVerified ? VERIFICATION_STATES.VERIFIED : VERIFICATION_STATES.UNKNOWN;
        }

        // Layer 4: User Approved (explicit HITL flag when requested/required)
        const userApproved = result?.status === 'WAITING_APPROVAL'
            ? false
            : (context?.userApproved !== undefined ? Boolean(context.userApproved) : null);

        // False Success & Anomaly Diagnostics
        const falseSuccessDetected = Boolean(taskCompleted && !evidenceVerified && evidenceRequired);
        const anomalies = [];
        if (hasRefusal) anomalies.push('output_refusal');
        if (falseSuccessDetected) anomalies.push('false_success_unverified_evidence');
        if ((evidenceReport.claimAnalysis?.contradictedClaims || 0) > 0) anomalies.push('claim_evidence_contradiction');
        if ((evidenceReport.claimAnalysis?.interSourceConflicts || 0) > 0) anomalies.push('inter_source_contradiction');
        if ((evidenceReport.claimAnalysis?.unretrievedCitationsCount || 0) > 0) anomalies.push('unretrieved_citation_hallucination');
        if ((evidenceReport.axes?.temporalValidity ?? 1) < 0.5) anomalies.push('stale_evidence_or_data');

        const limitations = [];
        if (!evidenceVerified && evidenceRequired) limitations.push('Evidence did not satisfy 7-axis verification criteria');
        if (result?.infraFailure) limitations.push('Execution encountered external provider rate limit / infra error');
        if (anomalies.length > 0) limitations.push(`Detected anomalies: ${anomalies.join(', ')}`);

        const toolsUsed = Array.from(new Set((result?.toolCalls || []).map(t => t.name || t.tool).filter(Boolean)));
        const evidenceSources = Array.from(new Set((result?.evidence || []).map(e => e.url || e.source).filter(Boolean)));

        return {
            taskCompleted,
            outputValidated,
            evidenceVerified,
            userApproved,
            verificationStatus,
            requiresEvidence: evidenceRequired,
            evidenceScore: evidenceReport.score,
            evidenceAxes: evidenceReport.axes,
            claimAnalysis: evidenceReport.claimAnalysis,
            confidence: evidenceVerified ? evidenceReport.score : Math.min(0.49, evidenceReport.score),
            toolsUsed,
            evidenceSources,
            stepsExecuted: (result?.toolCalls || []).length,
            verificationResults: {
                passed: evidenceVerified,
                validatorModified: Boolean(san.modified),
                anomalies
            },
            unresolvedLimitations: limitations,
            falseSuccessDetected
        };
    }

    /**
     * VERIFY -> REFLECT -> EXTRACT EXPERIENCE -> UPDATE MEMORY -> EVALUATE -> OPTIMIZE -> LEARN
     * Never loops infinitely and never triggers redundant LLM calls inside recursive harness probes.
     */
    async finalizeTaskEvolution({ taskId, userRequest, prepResult = null, result = {}, context = {} } = {}) {
        const id = String(taskId || prepResult?.taskId || `evo_${Date.now()}`);
        if (this._activeLoops.has(id)) {
            return { skipped: true, reason: 'reentrant_evolution_loop_prevented' };
        }
        this._activeLoops.add(id);

        try {
            const features = prepResult?.features || this.metaLearning.extractTaskFeatures(userRequest, context);
            const verificationReport = await this.verifyExecutionOutcome({ userRequest, result, features, context });

            // Extract concise structured lesson without leaking answers or unverified claims
            const errList = result?.error ? [result.error] : (Array.isArray(result?.errors) ? result.errors : []);
            const recoveryActions = Array.isArray(result?.recoveryActions) ? result.recoveryActions : [];
            const outputExcerpt = String(result?.result || '').slice(0, 260);
            const extractedLesson = verificationReport.evidenceVerified
                ? `Verified (${verificationReport.verificationStatus}) using strategy=${prepResult?.strategyPlan?.selectedStrategy || result?.mode || 'adaptive'} tools=[${verificationReport.toolsUsed.join(',') || 'none'}]`
                : `Unverified/deficit (${verificationReport.verificationStatus}): ${verificationReport.unresolvedLimitations.join('; ') || errList[0] || 'insufficient evidence'}`;

            // Update Tool Memory for observed tool invocations
            for (const tc of (result?.toolCalls || [])) {
                const tName = tc.name || tc.tool;
                if (!tName) continue;
                const diag = (tc.success === false && this.recoveryRouter)
                    ? this.recoveryRouter.diagnoseFailure(tName, tc.error || tc.outputSnippet || '')
                    : null;
                this.memory.recordToolOutcome({
                    toolName: tName,
                    taskType: features.domain,
                    success: tc.success !== false,
                    latencyMs: Number(tc.latencyMs || 0),
                    errorCategory: diag?.category || null,
                    errorMessage: tc.error || null
                });
            }

            // Tier 1 Evolution: Cognitive Adaptation across Episodic + Semantic + Contradiction Reconciliation
            if (this.governance) {
                this.governance.authorizeEvolutionAction({ tier: MUTATION_TIERS.TIER_1_KNOWLEDGE });
            }
            const pipelineProof = typeof this.memory.issuePipelineProof === 'function'
                ? this.memory.issuePipelineProof(id)
                : null;
            const strategyUsed = prepResult?.strategyPlan?.selectedStrategy || result?.mode || 'adaptive';

            // Tier 2 Evolution first so distilled structural protocol & abstract rule flow into Episode storage
            if (this.governance) {
                this.governance.authorizeEvolutionAction({ tier: MUTATION_TIERS.TIER_2_STRATEGY });
            }
            const metaUpdate = this.metaLearning.abstractAndLearnPrinciple({
                taskId: id,
                goal: userRequest,
                features,
                strategyUsed,
                toolsUsed: verificationReport.toolsUsed,
                errors: errList,
                recoveryActions,
                verificationReport,
                pipelineProof,
                outcome: {
                    taskCompleted: verificationReport.taskCompleted,
                    toolCalls: result?.toolCalls || [],
                    latencyMs: Number(result?.executionTimeMs || 0),
                    totalTokens: Number(result?.stats?.taskUsage?.totalTokens || 0)
                }
            });

            // Tier 1 Evolution: Cognitive Adaptation across Episodic + Semantic + Contradiction & Consolidation
            if (this.governance) {
                this.governance.authorizeEvolutionAction({ tier: MUTATION_TIERS.TIER_1_KNOWLEDGE });
            }
            const cognitiveUpdate = this.cognition.adaptAfterExecution({
                taskId: id,
                goal: userRequest,
                features,
                selectedPlan: prepResult?.strategyPlan || null,
                prediction: prepResult?.prediction || null,
                verificationReport,
                pipelineProof,
                learnedInRunId: context?.learnedInRunId || context?.benchmarkRunId || null,
                abstractRule: metaUpdate?.distilled?.actionPrinciple || null,
                workflowSteps: metaUpdate?.distilled?.workflowSteps || [],
                outcome: {
                    taskCompleted: verificationReport.taskCompleted,
                    strategyUsed,
                    modelUsed: result?.modelUsed || result?.stats?.model || context?.model || null,
                    toolsUsed: verificationReport.toolsUsed,
                    toolCalls: result?.toolCalls || [],
                    errors: errList,
                    recoveryActions,
                    latencyMs: Number(result?.executionTimeMs || 0),
                    totalTokens: Number(result?.stats?.taskUsage?.totalTokens || result?.stats?.totalTokens || 0),
                    infraFailure: Boolean(result?.infraFailure)
                },
                extractedClaim: outputExcerpt.length >= 20 ? {
                    concept: features.domain,
                    statement: outputExcerpt,
                    sources: verificationReport.evidenceSources
                } : null,
                extractedLesson
            });

            // Assemble strict 7-state verification & learning truth table (P0.1)
            const experienceValidated = Boolean(cognitiveUpdate?.episode?.verified && verificationReport.evidenceVerified);
            const principleValidated = Boolean(metaUpdate?.principleValidated && metaUpdate?.learned && experienceValidated);
            const skillValidated = Boolean(
                result?.skillExecution?.skillValidated
                ?? (context?.activeSkill?.status === 'ACTIVE' && verificationReport.evidenceVerified)
            );
            verificationReport.experienceValidated = experienceValidated;
            verificationReport.principleValidated = principleValidated;
            verificationReport.skillValidated = skillValidated;
            verificationReport.states7 = {
                TASK_COMPLETED: Boolean(verificationReport.taskCompleted),
                OUTPUT_VALIDATED: Boolean(verificationReport.outputValidated),
                EVIDENCE_VERIFIED: Boolean(verificationReport.evidenceVerified),
                EXPERIENCE_VALIDATED: experienceValidated,
                PRINCIPLE_VALIDATED: principleValidated,
                SKILL_VALIDATED: skillValidated,
                USER_APPROVED: verificationReport.userApproved
            };

            const learningPipelineStages = {
                OBSERVE: { status: 'done', taskId: id, domain: features.domain },
                EXECUTE: { status: verificationReport.taskCompleted ? 'done' : 'failed', steps: verificationReport.stepsExecuted },
                COLLECT_EVIDENCE: { status: verificationReport.evidenceSources.length > 0 || verificationReport.toolsUsed.length > 0 ? 'done' : 'empty', sourcesCount: verificationReport.evidenceSources.length },
                VERIFY_RESULT: { status: verificationReport.verificationStatus, evidenceVerified: verificationReport.evidenceVerified, score: verificationReport.evidenceScore },
                REFLECT: { status: 'done', failureRootCauses: cognitiveUpdate?.episodeReflection?.failureRootCauses || [] },
                EXTRACT_EXPERIENCE: { status: 'done', experienceId: cognitiveUpdate?.episode?.episodeId || null, knowledgeTier: cognitiveUpdate?.episode?.knowledgeTier || 'UNVERIFIED_EXPERIENCE' },
                VALIDATE_EXPERIENCE: { status: experienceValidated ? 'validated' : 'unverified_quarantined', experienceValidated },
                UPDATE_MEMORY: { status: 'done', provenance: cognitiveUpdate?.episode?.provenance || 'UNVERIFIED_INFERENCE' },
                GENERALIZE: { status: principleValidated ? 'verified_principle_promoted' : 'candidate_only_not_promoted', principleValidated, knowledgeTier: metaUpdate?.knowledgeTier || 'CANDIDATE_PRINCIPLE' }
            };

            // Close WorkManager tracking
            this.workManager.completeWork(id, {
                success: verificationReport.taskCompleted && (verificationReport.evidenceVerified || !verificationReport.requiresEvidence),
                verificationReport,
                error: errList[0] || null
            });
            this.memory.clearWorkingMemory(id);

            return {
                taskId: id,
                verificationReport,
                states7: verificationReport.states7,
                learningPipelineStages,
                cognitiveUpdate,
                metaUpdate,
                extractedLesson
            };
        } finally {
            this._activeLoops.delete(id);
        }
    }

    getCycleStatus() {
        return {
            memoryStats: this.memory.getSummaryStats(),
            metaLearningStats: this.metaLearning.getStats(),
            workManager: this.workManager.getSummary(),
            harnessOptimizer: this.harnessOptimizer ? {
                activeVersion: this.harnessOptimizer.registry?.getActiveSnapshot?.()?.version || 'v1.0.0',
                runningCount: this.harnessOptimizer._runningCount || 0
            } : null,
            auditLogTailCount: this.governance ? this.governance.readAuditLogs(20).length : 0
        };
    }
}

module.exports = { SelfEvolutionLoop };
