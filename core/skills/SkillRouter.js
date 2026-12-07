/**
 * core/skills/SkillRouter.js
 * Multi-signal Skill Router with Progressive Disclosure (Level 1 -> Level 2),
 * word-boundary keyword precision, intent + semantic TF-IDF/concept similarity,
 * capability/tool/permission gating, cost estimation, and optional LLM selector.
 */

'use strict';

const { tokenizeNormalized, jaccardAndCosineSimilarity } = require('../evolution/UnifiedMemorySystem');
const { SKILL_STATUS } = require('./SkillRegistry');
const { estimateTokens } = require('./SkillLoader');

const SKILL_EXECUTION_MODES = Object.freeze({
    PROMPT_GUIDED: 'PROMPT_GUIDED',
    TOOL_ASSISTED: 'TOOL_ASSISTED',
    WORKFLOW_EXECUTION: 'WORKFLOW_EXECUTION',
    MULTI_AGENT_COMPOSITION: 'MULTI_AGENT_COMPOSITION'
});

function selectSkillExecutionMode(skill = {}, taskText = '', { selectedCount = 1, hasDependencies = false, forceMultiAgent = false } = {}) {
    const prompt = String(taskText || '');
    const multiAgentSignal = forceMultiAgent || /\b(?:multi[\s-]?agent|specialist\s+agents?|audit\s+.*\s+security\s+.*\s+benchmark|parallel\s+specialists?|research\s+agent|security\s+agent|code\s+audit\s+agent)\b/i.test(prompt);
    if (selectedCount >= 2 && (multiAgentSignal || (selectedCount >= 3 && prompt.length >= 100))) {
        return SKILL_EXECUTION_MODES.MULTI_AGENT_COMPOSITION;
    }
    const procText = String(skill?.sections?.Procedure || skill?.instructions || '');
    const numberedSteps = (procText.match(/^\s*\d+\.\s+/gm) || []).length;
    if (hasDependencies || numberedSteps >= 3 || selectedCount >= 2) {
        return SKILL_EXECUTION_MODES.WORKFLOW_EXECUTION;
    }
    if (Array.isArray(skill?.requiredTools) && skill.requiredTools.length > 0) {
        return SKILL_EXECUTION_MODES.TOOL_ASSISTED;
    }
    return SKILL_EXECUTION_MODES.PROMPT_GUIDED;
}

function wordBoundaryMatch(text, phrase) {
    const clean = String(phrase || '').trim().toLowerCase();
    if (!clean) return false;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (/^[a-z0-9._\-\s]+$/i.test(clean)) {
        return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(text);
    }
    return String(text || '').toLowerCase().includes(clean);
}

function classifyTaskIntents(taskText = '') {
    const low = String(taskText || '').toLowerCase();
    const intents = new Set();
    if (/\b(?:research|literature|paper|arxiv|pubmed|wikipedia|citation|primary\s+sources?|document\s+analysis|verify\s+fact|investigate|cross-check)\b/i.test(low)) intents.add('deep-research');
    if (/\b(?:code|coding|debug|bug|fix|implement|function|algorithm|refactor|unit\s+test|traceback|syntaxerror|stack\s*trace|python|javascript|node\.?js)\b/i.test(low)) intents.add('coding-debugging');
    if (/\b(?:github|repo|repository|audit|codebase|architecture|pull\s*request|commit|dependency\s+graph|security\s+audit|static\s+analysis)\b/i.test(low)) intents.add('github-repo-audit');
    if (/\b(?:csv|xlsx|excel|spreadsheet|pandas|dataframe|dataset|statistics|regression|correlation|aggregate|group\s*by|mean|median|std|percentile|chart|metrics)\b/i.test(low)) intents.add('data-analysis');
    if (/\b(?:benchmark|ablation|holdout|gaia|eval(?:uation)?|pass\s*rate|token\s+cost|latency|baseline\s+vs|evidence\s+quality|harness\s+optimization)\b/i.test(low)) intents.add('ai-agent-benchmark');
    return Array.from(intents);
}

class SkillRouter {
    /**
     * @param {import('./SkillRegistry').SkillRegistry} registry
     * @param {object} [options]
     */
    constructor(registry, options = {}) {
        if (!registry) throw new Error('SkillRouter requires SkillRegistry');
        this.registry = registry;
        this.activationThreshold = Number(options.activationThreshold ?? 0.34);
        this.maxSelectedSkills = Number(options.maxSelectedSkills ?? 2);
        this.defaultAvailableTools = Array.isArray(options.availableTools) ? options.availableTools : [
            'WEB_SEARCH', 'ACADEMIC_SEARCH', 'READ_URL', 'READ_FILE', 'WRITE_FILE', 'LIST_FILES',
            'RUN_CODE', 'RUN_CMD', 'SEARCH_ARTIFACT', 'INSPECT_DOCUMENT', 'INSPECT_SPREADSHEET',
            'ANALYZE_IMAGE', 'GET_MEDIA_TRANSCRIPT'
        ];
        this.defaultAllowedPermissions = Array.isArray(options.allowedPermissions) ? options.allowedPermissions : [
            'read_only', 'code_execution', 'web_read', 'file_read', 'file_write_workspace'
        ];
    }

    /**
     * Route a task strictly using Level-1 metadata first; load Level-2 ONLY for selected skills.
     */
    async route(taskText, context = {}) {
        const prompt = String(taskText || '').trim();
        const availableTools = Array.isArray(context.availableTools) ? context.availableTools : this.defaultAvailableTools;
        const allowedPermissions = Array.isArray(context.allowedPermissions) ? context.allowedPermissions : this.defaultAllowedPermissions;
        const maxSkills = Math.max(1, Number(context.maxSkills || this.maxSelectedSkills));
        const allowNonActive = Boolean(context.allowNonActiveForEval);
        const l1StartMs = Date.now();
        const skills = this.registry.listSkills({
            status: allowNonActive ? null : SKILL_STATUS.ACTIVE,
            includeAllStatuses: allowNonActive
        });

        const totalLevel1Tokens = skills.reduce((s, sk) => s + estimateTokens(`${sk.name} ${sk.description}`), 0);
        const l1LoadMs = Date.now() - l1StartMs;
        if (!prompt || skills.length === 0) {
            return {
                selectedSkills: [],
                rejectedSkills: [],
                detectedIntents: [],
                disclosureLevel: 1,
                totalLevel1Tokens,
                totalLoadedTokens: totalLevel1Tokens,
                disclosureMetrics: {
                    l1LoadMs,
                    l2LoadMs: 0,
                    l3LoadMs: 0,
                    tokensBeforeLoad: totalLevel1Tokens,
                    tokensAfterL2: totalLevel1Tokens,
                    tokensAfterL3: totalLevel1Tokens,
                    onDemandL3Triggered: false
                },
                declinedReason: !prompt ? 'empty_prompt' : 'no_active_skills'
            };
        }

        const qTokens = tokenizeNormalized(prompt);
        const detectedIntents = classifyTaskIntents(prompt);
        const scored = [];
        const rejectedSkills = [];

        for (const sk of skills) {
            const rejectionReasons = [];
            if (!sk.securitySafe) rejectionReasons.push('security_unsafe');
            if (!allowNonActive && sk.status !== SKILL_STATUS.ACTIVE) rejectionReasons.push(`status_${sk.status}_not_active`);

            // Permission gate
            const missingPerms = (sk.requiredPermissions || []).filter(p => !allowedPermissions.includes(p));
            if (missingPerms.length > 0) {
                rejectionReasons.push(`missing_permissions:${missingPerms.join(',')}`);
            }

            // Tool capability gate
            const missingTools = (sk.requiredTools || []).filter(t => !availableTools.includes(t));
            if (missingTools.length > 0) {
                rejectionReasons.push(`missing_tools:${missingTools.join(',')}`);
            }

            // Score 1: Word-boundary keyword hits (multi-word exact trigger phrases carry high precision even for newly created custom skills)
            const kws = sk.triggerConditions?.keywords || [];
            const kwHits = kws.filter(kw => wordBoundaryMatch(prompt, kw));
            const hasStrongPhraseHit = kwHits.some(k => k.includes(' ') || k.length >= 9);
            const kwScore = kwHits.length === 0
                ? 0
                : Math.min(1, 0.50 + 0.25 * (kwHits.length - 1) + (hasStrongPhraseHit ? 0.25 : 0));

            // Score 2: Intent classification hit (supports built-in intents, explicit domain hints, and custom dynamic skill exact trigger phrases)
            const skIntents = new Set([sk.id, sk.category, ...(sk.triggerConditions?.intents || []), ...(sk.triggerConditions?.domains || [])].map(s => String(s || '').toLowerCase()));
            const intentMatch = detectedIntents.some(i => skIntents.has(i.toLowerCase())) ? 1 : 0;
            const domainHintMatch = context.domain && skIntents.has(String(context.domain).toLowerCase()) ? 0.65 : 0;
            const customPhraseIntent = (intentMatch === 0 && hasStrongPhraseHit) ? 0.55 : 0;
            const intentScore = Math.max(intentMatch, domainHintMatch, customPhraseIntent);

            // Score 3: Semantic lexical/concept similarity
            const skTokens = tokenizeNormalized(`${sk.name} ${sk.description} ${kws.join(' ')} ${(sk.triggerConditions?.intents || []).join(' ')}`);
            const semanticScore = jaccardAndCosineSimilarity(qTokens, skTokens);

            // Score 4: Historical reliability bonus (bounded so untested valid skills still route fairly)
            const histReliability = typeof sk.successMetrics?.taskSuccessRate === 'number'
                ? sk.successMetrics.taskSuccessRate
                : 0.75;

            const relevance = Math.round((kwScore * 0.42 + intentScore * 0.34 + semanticScore * 0.24) * 1000) / 1000;
            const confidence = Math.round((relevance * 0.85 + histReliability * 0.15) * 1000) / 1000;

            if (rejectionReasons.length > 0) {
                rejectedSkills.push({ id: sk.id, name: sk.name, relevance, confidence, reasons: rejectionReasons });
                continue;
            }
            if (relevance < this.activationThreshold || (kwHits.length === 0 && intentScore === 0 && semanticScore < 0.28)) {
                rejectedSkills.push({ id: sk.id, name: sk.name, relevance, confidence, reasons: ['below_relevance_threshold'] });
                continue;
            }

            scored.push({
                id: sk.id,
                name: sk.name,
                version: sk.version,
                category: sk.category,
                relevance,
                confidence,
                kwHits,
                intentScore,
                semanticScore,
                requiredTools: sk.requiredTools,
                requiredPermissions: sk.requiredPermissions,
                dependencies: sk.dependencies,
                estimatedLevel2Tokens: 450
            });
        }

        scored.sort((a, b) => (b.relevance - a.relevance) || (b.confidence - a.confidence));

        // Optional LLM tie-breaker / selection refinement when provided and multiple candidates compete
        let finalPicked = scored.slice(0, maxSkills);
        if (typeof context.llmSelector === 'function' && scored.length > 1) {
            try {
                const chosenIds = await context.llmSelector({ prompt, candidates: scored.slice(0, 5), maxSkills });
                if (Array.isArray(chosenIds) && chosenIds.length > 0) {
                    const idSet = new Set(chosenIds);
                    const refined = scored.filter(c => idSet.has(c.id)).slice(0, maxSkills);
                    if (refined.length > 0) finalPicked = refined;
                }
            } catch (_) {}
        }

        // Progressive Disclosure Level 2 (+ selective on-demand Level 3 when reference keywords match)
        const selectedWithL2 = [];
        let loadedL2Tokens = 0;
        let loadedL3Tokens = 0;
        let l2LoadMs = 0;
        let l3LoadMs = 0;
        let onDemandL3Triggered = false;
        const promptLower = prompt.toLowerCase();

        for (const pick of finalPicked) {
            try {
                const rec = this.registry.getSkill(pick.id);
                const refs = rec?.supportingResources?.references || [];
                const refMatched = refs.some(rf => {
                    const stem = String(rf).replace(/^references[\\/]/i, '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').toLowerCase();
                    return stem.split(/\s+/).some(w => w.length >= 4 && promptLower.includes(w));
                });
                const shouldLoadL3 = Boolean(context.loadLevel3 || refMatched);
                const tL2 = Date.now();
                const payloadL2 = this.registry.loadSkillProgressive(pick.id, 2, {
                    allowNonActive,
                    allowedPermissions,
                    taskQuery: prompt
                });
                l2LoadMs += (Date.now() - tL2);
                loadedL2Tokens += Number(payloadL2.estimatedLevel2Tokens || 0);

                let loadedResources = [];
                let l3Tok = 0;
                if (shouldLoadL3) {
                    const tL3 = Date.now();
                    const payloadL3 = this.registry.loadSkillProgressive(pick.id, 3, {
                        allowNonActive,
                        allowedPermissions,
                        taskQuery: prompt
                    });
                    l3LoadMs += (Date.now() - tL3);
                    loadedResources = payloadL3.loadedResources || [];
                    l3Tok = Number(payloadL3.estimatedLevel3Tokens || 0);
                    loadedL3Tokens += l3Tok;
                    if (loadedResources.length > 0) onDemandL3Triggered = true;
                }

                const executionMode = selectSkillExecutionMode(
                    { ...pick, sections: payloadL2.sections, instructions: payloadL2.instructions },
                    prompt,
                    {
                        selectedCount: finalPicked.length,
                        hasDependencies: (pick.dependencies || []).length > 0,
                        forceMultiAgent: Boolean(context.forceMultiAgent)
                    }
                );

                selectedWithL2.push({
                    ...pick,
                    activationReason: `kw=[${(pick.kwHits || []).join(',')}] intent=${pick.intentScore} semantic=${pick.semanticScore} rel=${pick.relevance}`,
                    executionMode,
                    disclosureLevel: shouldLoadL3 && loadedResources.length > 0 ? 3 : 2,
                    instructions: payloadL2.instructions,
                    sections: payloadL2.sections,
                    loadedResources,
                    estimatedTokens: Number(payloadL2.estimatedLevel2Tokens || 0) + l3Tok
                });
            } catch (loadErr) {
                rejectedSkills.push({ id: pick.id, name: pick.name, relevance: pick.relevance, confidence: pick.confidence, reasons: [`load_failed:${loadErr.message}`] });
            }
        }

        const highestLevel = selectedWithL2.some(s => s.disclosureLevel === 3) ? 3 : (selectedWithL2.length > 0 ? 2 : 1);
        return {
            selectedSkills: selectedWithL2,
            rejectedSkills,
            detectedIntents,
            disclosureLevel: highestLevel,
            totalLevel1Tokens,
            totalLoadedTokens: totalLevel1Tokens + loadedL2Tokens + loadedL3Tokens,
            disclosureMetrics: {
                l1LoadMs,
                l2LoadMs,
                l3LoadMs,
                tokensBeforeLoad: totalLevel1Tokens,
                tokensAfterL2: totalLevel1Tokens + loadedL2Tokens,
                tokensAfterL3: totalLevel1Tokens + loadedL2Tokens + loadedL3Tokens,
                onDemandL3Triggered
            },
            declinedReason: selectedWithL2.length === 0 ? 'no_skill_met_threshold_or_permissions' : null
        };
    }
}

module.exports = {
    SkillRouter,
    SKILL_EXECUTION_MODES,
    selectSkillExecutionMode,
    wordBoundaryMatch,
    classifyTaskIntents
};
