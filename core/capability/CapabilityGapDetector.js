/**
 * core/capability/CapabilityGapDetector.js
 * Phase 1A & 1B: Capability Gap Detection + Capability Acquisition Decision Engine.
 *
 * Strictly distinguishes 7 gap categories:
 *   1. KNOWLEDGE_GAP
 *   2. SKILL_GAP
 *   3. TOOL_GAP
 *   4. DEPENDENCY_GAP
 *   5. PERMISSION_GAP
 *   6. INFRASTRUCTURE_LIMITATION
 *   7. FUNDAMENTAL_LIMITATION
 *
 * Decision Engine prefers the simplest reliable solution:
 *   REUSE_EXISTING_SKILL -> COMPOSE_EXISTING_SKILLS -> MODIFY_EXISTING_SKILL ->
 *   BUILD_EXECUTABLE_TOOL / CREATE_NEW_SKILL -> INTEGRATE_EXTERNAL_TOOL ->
 *   REQUEST_USER_APPROVAL -> EXPLAIN_UNAVAILABLE
 */

'use strict';

const GAP_TYPES = Object.freeze({
    KNOWLEDGE_GAP: 'KNOWLEDGE_GAP',
    SKILL_GAP: 'SKILL_GAP',
    TOOL_GAP: 'TOOL_GAP',
    DEPENDENCY_GAP: 'DEPENDENCY_GAP',
    PERMISSION_GAP: 'PERMISSION_GAP',
    INFRASTRUCTURE_LIMITATION: 'INFRASTRUCTURE_LIMITATION',
    FUNDAMENTAL_LIMITATION: 'FUNDAMENTAL_LIMITATION'
});

const ACQUISITION_DECISIONS = Object.freeze({
    REUSE_EXISTING_SKILL: 'REUSE_EXISTING_SKILL',
    COMPOSE_EXISTING_SKILLS: 'COMPOSE_EXISTING_SKILLS',
    MODIFY_EXISTING_SKILL: 'MODIFY_EXISTING_SKILL',
    CREATE_NEW_SKILL: 'CREATE_NEW_SKILL',
    BUILD_EXECUTABLE_TOOL: 'BUILD_EXECUTABLE_TOOL',
    INTEGRATE_EXTERNAL_TOOL: 'INTEGRATE_EXTERNAL_TOOL',
    REQUEST_USER_APPROVAL: 'REQUEST_USER_APPROVAL',
    EXPLAIN_UNAVAILABLE: 'EXPLAIN_UNAVAILABLE',
    NO_GAP_STANDARD_EXECUTION: 'NO_GAP_STANDARD_EXECUTION'
});

// Structured capability profiles for accurate intent/tool/artifact detection (no arbitrary creation on simple Q&A!)
const CAPABILITY_SIGNATURES = [
    {
        capabilityName: 'video-creation',
        domain: 'media_video',
        requiresExecutableArtifact: true,
        pattern: /\b(create|generate|make|produce|render|build)\b[\s\S]{0,60}\b(video|mp4|clip|product\s+intro(?:duction)?\s+video|promo\s+video|narrated\s+video)\b|\b(tạo|làm|dựng)\s+video\b/i,
        subCapabilities: ['audio-narration', 'subtitle-generation', 'visual-slide-rendering'],
        requiredTools: ['ffmpeg', 'python'],
        expectedOutputs: ['mp4_video_file', 'srt_subtitle_file', 'ffprobe_verification'],
        riskLevel: 'low',
        estimatedComplexity: 'high'
    },
    {
        capabilityName: 'audio-narration',
        domain: 'media_audio',
        requiresExecutableArtifact: true,
        pattern: /\b(generate|create|synthesize|process)\b[\s\S]{0,50}\b(audio|narration|voiceover|wav|speech\s+track)\b/i,
        subCapabilities: [],
        requiredTools: ['python'],
        expectedOutputs: ['wav_audio_file'],
        riskLevel: 'low',
        estimatedComplexity: 'low'
    },
    {
        capabilityName: 'subtitle-generation',
        domain: 'media_subtitle',
        requiresExecutableArtifact: true,
        pattern: /\b(generate|create|build|sync)\b[\s\S]{0,50}\b(subtitles?|srt|captions?|vtt)\b/i,
        subCapabilities: [],
        requiredTools: ['python'],
        expectedOutputs: ['srt_subtitle_file'],
        riskLevel: 'low',
        estimatedComplexity: 'low'
    },
    {
        capabilityName: 'image-processing',
        domain: 'media_image',
        requiresExecutableArtifact: true,
        pattern: /\b(process|resize|watermark|thumbnail|crop|convert|annotate|generate\s+banner|image\s+processing)\b[\s\S]{0,50}\b(image|png|jpg|jpeg|webp|photo|banner)\b/i,
        subCapabilities: [],
        requiredTools: ['python'],
        expectedOutputs: ['processed_image_file'],
        riskLevel: 'low',
        estimatedComplexity: 'medium'
    },
    {
        capabilityName: 'csv-data-analysis',
        domain: 'data_analysis',
        requiresExecutableArtifact: true,
        pattern: /\b(build|create|write|run)\b[\s\S]{0,50}\b(csv\s+(?:data\s+)?analys\w*|csv\s+profiler|csv\s+report|tabular\s+metrics)\b/i,
        subCapabilities: [],
        requiredTools: ['node'],
        expectedOutputs: ['json_analytics_report'],
        riskLevel: 'low',
        estimatedComplexity: 'medium'
    },
    {
        capabilityName: 'document-conversion',
        domain: 'document_conversion',
        requiresExecutableArtifact: true,
        pattern: /\b(convert\w*|transform\w*|export\w*)\b[\s\S]{0,50}\b(markdown|md|html|docx|document|report)\b[\s\S]{0,30}\b(to|into)\b[\s\S]{0,30}\b(html\d*|pdf|markdown|json)\b|\bdocument\s+conversion\b/i,
        subCapabilities: [],
        requiredTools: ['python'],
        expectedOutputs: ['converted_document_file'],
        riskLevel: 'low',
        estimatedComplexity: 'medium'
    },
    {
        capabilityName: 'web-data-extraction',
        domain: 'web_extraction',
        requiresExecutableArtifact: true,
        pattern: /\b(extract|scrape|parse)\b[\s\S]{0,50}\b(website|html|web\s+page|dom|product\s+catalog|table\s+from\s+html)\b/i,
        subCapabilities: [],
        requiredTools: ['node'],
        expectedOutputs: ['structured_extracted_json'],
        riskLevel: 'low',
        estimatedComplexity: 'medium'
    },
    {
        capabilityName: 'pdf-info-extraction',
        domain: 'pdf_extraction',
        requiresExecutableArtifact: true,
        pattern: /\b(extract\w*|parse\w*|inspect\w*|summariz\w*|create|build)\b[\s\S]{0,50}\b(pdf\s+(?:info(?:rmation)?|text|metadata|document|file))\b/i,
        subCapabilities: [],
        requiredTools: ['python'],
        expectedOutputs: ['extracted_pdf_json'],
        riskLevel: 'low',
        estimatedComplexity: 'medium'
    },
    {
        capabilityName: 'multi-step-report-workflow',
        domain: 'report_generation',
        requiresExecutableArtifact: true,
        pattern: /\b(multi-?step\s+report|executive\s+report\s+workflow|generate\s+structured\s+report\s+from\s+data|report\s+generation\s+workflow)\b/i,
        subCapabilities: ['csv-data-analysis', 'document-conversion'],
        requiredTools: ['node'],
        expectedOutputs: ['markdown_report_file', 'json_summary'],
        riskLevel: 'low',
        estimatedComplexity: 'medium'
    }
];

const HIGH_RISK_APPROVAL_RE = /\b(install\s+system|apt-get|choco\s+install|winget|paid\s+api|credit\s+card|billing|purchase|deploy\s+production|drop\s+table|delete\s+account|upload\s+private|external\s+account)\b/i;
const FUNDAMENTAL_LIMIT_RE = /\b(time\s+travel|predict\s+exact\s+future\s+lottery|physically\s+deliver\s+package|break\s+aes-256)\b/i;

class CapabilityGapDetector {
    constructor({ skillRegistry = null, capabilityMemory = null } = {}) {
        this.skillRegistry = skillRegistry;
        this.capabilityMemory = capabilityMemory;
    }

    /**
     * Detect whether a task requires autonomous capability acquisition and classify the exact gap type.
     */
    detectGap({
        userRequest = '',
        skillPlan = null,
        executionTrace = null,
        toolErrors = [],
        envInventory = null,
        permissions = ['sandbox_read', 'sandbox_write', 'sandbox_exec'],
        acquiredSkills = []
    } = {}) {
        const text = String(userRequest || '').trim();
        const errors = Array.isArray(toolErrors) ? toolErrors : [];

        // 1. Check fundamental impossibility first
        if (FUNDAMENTAL_LIMIT_RE.test(text)) {
            return {
                hasGap: true,
                capabilityName: 'unsupported-physical-or-impossible',
                gapType: GAP_TYPES.FUNDAMENTAL_LIMITATION,
                userObjective: text.slice(0, 300),
                missingFunctionality: 'Task requests a physically or mathematically impossible operation',
                rootCause: 'Fundamental capability limitation outside software execution',
                requiredInputs: [],
                expectedOutputs: [],
                requiredTools: [],
                riskLevel: 'high',
                estimatedComplexity: 'impossible',
                existingReusableComponents: [],
                proposedSolution: 'Explain limitation clearly without attempting code generation.'
            };
        }

        // 2. Match known executable capability signatures OR explicit build/broken-skill signals
        const matchedSig = CAPABILITY_SIGNATURES.find(s => s.pattern.test(text)) || null;

        // Check existing ACTIVE executable skills (in ACAE registry / SkillRegistry)
        const activeAcquired = Array.isArray(acquiredSkills)
            ? acquiredSkills.filter(s => s.status === 'ACTIVE')
            : [];
        const activeRegistrySkills = this.skillRegistry
            ? this.skillRegistry.listSkills({ status: 'ACTIVE' })
            : [];

        const matchedExistingSkill = matchedSig
            ? activeAcquired.find(s => s.id === matchedSig.capabilityName || s.capabilityName === matchedSig.capabilityName)
                || activeRegistrySkills.find(s => s.id === matchedSig.capabilityName && s.executablePath)
            : null;

        // Check if existing skill failed repeatedly -> broken skill / schema adaptation gap!
        const hasRepeatedToolFailures = errors.length >= 2 || errors.some(e => /schema|format|incompatible|broken|not\s+found|unsupported/i.test(String(e)));

        // Check permission / approval blocker
        if (HIGH_RISK_APPROVAL_RE.test(text) && !permissions.includes('approved_high_risk')) {
            return {
                hasGap: true,
                capabilityName: matchedSig?.capabilityName || 'high-risk-external-operation',
                gapType: GAP_TYPES.PERMISSION_GAP,
                userObjective: text.slice(0, 300),
                missingFunctionality: 'Explicit user approval required for high-risk, paid, external-account, or system-level operation',
                rootCause: 'Governance security policy blocks unapproved privileged/paid actions',
                requiredInputs: ['explicit_user_approval'],
                expectedOutputs: [],
                requiredTools: matchedSig?.requiredTools || [],
                riskLevel: 'high',
                estimatedComplexity: 'blocked_approval',
                existingReusableComponents: matchedExistingSkill ? [matchedExistingSkill.id] : [],
                proposedSolution: 'Request explicit human approval with exact risk and cost disclosure.'
            };
        }

        // If an executable skill already exists AND is healthy -> reuse!
        if (matchedExistingSkill && !hasRepeatedToolFailures) {
            return {
                hasGap: false,
                reusableSkill: matchedExistingSkill,
                capabilityName: matchedSig.capabilityName,
                gapType: null,
                userObjective: text.slice(0, 300),
                existingReusableComponents: [matchedExistingSkill.id],
                proposedSolution: `Reuse verified ACTIVE skill [${matchedExistingSkill.id}@${matchedExistingSkill.version}]`
            };
        }

        // If an existing skill exists BUT failed on new format / broken dependency -> SKILL_GAP (modify/upgrade)
        if (matchedExistingSkill && hasRepeatedToolFailures) {
            return {
                hasGap: true,
                capabilityName: matchedSig.capabilityName,
                gapType: GAP_TYPES.SKILL_GAP,
                needsModification: true,
                brokenSkill: matchedExistingSkill,
                userObjective: text.slice(0, 300),
                missingFunctionality: `Existing skill [${matchedExistingSkill.id}] failed under current input format or dependency`,
                rootCause: `Runtime failure: ${errors.slice(0, 2).join(' | ')}`,
                requiredInputs: ['task_inputs', 'previous_skill_code', 'failure_diagnostics'],
                expectedOutputs: matchedSig.expectedOutputs,
                requiredTools: matchedSig.requiredTools,
                riskLevel: matchedSig.riskLevel,
                estimatedComplexity: 'medium',
                existingReusableComponents: [matchedExistingSkill.id],
                proposedSolution: `Diagnose failure, build controlled version bump for [${matchedExistingSkill.id}], verify in sandbox, preserve rollback.`
            };
        }

        // Check composable sub-capabilities already verified & active (Cross-Domain Transfer!)
        const reusableSubSkills = [];
        if (matchedSig && Array.isArray(matchedSig.subCapabilities)) {
            for (const subId of matchedSig.subCapabilities) {
                const found = activeAcquired.find(s => s.id === subId || s.capabilityName === subId);
                if (found) reusableSubSkills.push(found);
            }
        }

        // Check missing binary dependency on host if envInventory provided
        if (matchedSig && envInventory && envInventory.cmds) {
            const missingBins = (matchedSig.requiredTools || []).filter(t => {
                if (t === 'python' || t === 'python3') return !(envInventory.cmds.python || envInventory.cmds.python3);
                if (t === 'ffprobe') return !(envInventory.cmds.ffprobe || envInventory.cmds.ffmpeg);
                return envInventory.cmds[t] === false;
            });
            if (missingBins.length > 0) {
                return {
                    hasGap: true,
                    capabilityName: matchedSig.capabilityName,
                    gapType: GAP_TYPES.DEPENDENCY_GAP,
                    missingDependencies: missingBins,
                    userObjective: text.slice(0, 300),
                    missingFunctionality: `Required host runtime binaries missing: ${missingBins.join(', ')}`,
                    rootCause: `Environment lacks [${missingBins.join(', ')}]`,
                    requiredInputs: ['user_dependency_approval_or_install'],
                    expectedOutputs: matchedSig.expectedOutputs,
                    requiredTools: matchedSig.requiredTools,
                    riskLevel: 'medium',
                    estimatedComplexity: 'blocked_dependency',
                    existingReusableComponents: reusableSubSkills.map(s => s.id),
                    proposedSolution: `Report missing host binaries [${missingBins.join(', ')}] or request approval to install / use alternative workflow.`
                };
            }
        }

        // Missing executable capability detected!
        if (matchedSig) {
            const hasExecutableSkillInPlan = Boolean(
                skillPlan?.skills?.some(s => s.id === matchedSig.capabilityName && s.executablePath)
            );
            if (!hasExecutableSkillInPlan) {
                return {
                    hasGap: true,
                    capabilityName: matchedSig.capabilityName,
                    domain: matchedSig.domain,
                    gapType: matchedSig.requiresExecutableArtifact ? GAP_TYPES.TOOL_GAP : GAP_TYPES.SKILL_GAP,
                    userObjective: text.slice(0, 300),
                    missingFunctionality: `No verified executable skill/tool available for [${matchedSig.capabilityName}]`,
                    rootCause: 'Capability absent from active executable SkillRegistry',
                    requiredInputs: ['user_task_parameters'],
                    expectedOutputs: matchedSig.expectedOutputs,
                    requiredTools: matchedSig.requiredTools,
                    riskLevel: matchedSig.riskLevel,
                    estimatedComplexity: matchedSig.estimatedComplexity,
                    existingReusableComponents: reusableSubSkills.map(s => s.id),
                    composableSubSkills: reusableSubSkills,
                    proposedSolution: reusableSubSkills.length > 0
                        ? `Compose existing verified skills [${reusableSubSkills.map(s => s.id).join(', ')}] with a new executable orchestrator tool for [${matchedSig.capabilityName}].`
                        : `Research, design, build, sandbox-test, independently verify, and activate executable skill [${matchedSig.capabilityName}].`
                };
            }
        }

        // Do NOT spam new skills for routine LLM Q&A or single transient errors!
        return {
            hasGap: false,
            capabilityName: null,
            gapType: null,
            userObjective: text.slice(0, 300),
            existingReusableComponents: (skillPlan?.skills || []).map(s => s.id),
            proposedSolution: 'Proceed with normal AgentOrchestrator execution pipeline.'
        };
    }

    /**
     * Phase 1B: Capability Acquisition Decision Engine — selects the simplest reliable action.
     */
    decideAcquisitionAction(gap) {
        if (!gap) return { action: ACQUISITION_DECISIONS.NO_GAP_STANDARD_EXECUTION, rationale: 'No gap object provided' };
        if (!gap.hasGap) {
            if (gap.reusableSkill) {
                return {
                    action: ACQUISITION_DECISIONS.REUSE_EXISTING_SKILL,
                    targetSkillId: gap.reusableSkill.id,
                    rationale: `Verified ACTIVE skill [${gap.reusableSkill.id}@${gap.reusableSkill.version}] already satisfies capability.`
                };
            }
            return {
                action: ACQUISITION_DECISIONS.NO_GAP_STANDARD_EXECUTION,
                rationale: 'No executable capability gap detected; avoid unnecessary skill creation.'
            };
        }

        if (gap.gapType === GAP_TYPES.FUNDAMENTAL_LIMITATION || gap.gapType === GAP_TYPES.INFRASTRUCTURE_LIMITATION) {
            return {
                action: ACQUISITION_DECISIONS.EXPLAIN_UNAVAILABLE,
                rationale: gap.rootCause
            };
        }

        if (gap.gapType === GAP_TYPES.PERMISSION_GAP || gap.gapType === GAP_TYPES.DEPENDENCY_GAP) {
            return {
                action: ACQUISITION_DECISIONS.REQUEST_USER_APPROVAL,
                rationale: gap.rootCause,
                missingDependencies: gap.missingDependencies || []
            };
        }

        if (gap.needsModification && gap.brokenSkill) {
            return {
                action: ACQUISITION_DECISIONS.MODIFY_EXISTING_SKILL,
                targetSkillId: gap.brokenSkill.id,
                rationale: `Repair/adapt existing skill [${gap.brokenSkill.id}] via controlled version update with rollback.`
            };
        }

        if (Array.isArray(gap.composableSubSkills) && gap.composableSubSkills.length >= 2) {
            return {
                action: ACQUISITION_DECISIONS.COMPOSE_EXISTING_SKILLS,
                subSkills: gap.composableSubSkills.map(s => s.id),
                rationale: `Compose ${gap.composableSubSkills.length} verified prior capabilities [${gap.composableSubSkills.map(s => s.id).join(', ')}] into [${gap.capabilityName}].`
            };
        }

        if (gap.gapType === GAP_TYPES.TOOL_GAP) {
            return {
                action: ACQUISITION_DECISIONS.BUILD_EXECUTABLE_TOOL,
                rationale: `Build and sandbox-verify real executable tool + skill package for [${gap.capabilityName}].`
            };
        }

        return {
            action: ACQUISITION_DECISIONS.CREATE_NEW_SKILL,
            rationale: `Create and verify new skill for [${gap.capabilityName}].`
        };
    }
}

module.exports = {
    CapabilityGapDetector,
    GAP_TYPES,
    ACQUISITION_DECISIONS,
    CAPABILITY_SIGNATURES
};
