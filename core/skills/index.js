/**
 * core/skills/index.js
 * Complete Level 7 Skill Engine public facade.
 */

'use strict';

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
const { SkillRouter, wordBoundaryMatch, classifyTaskIntents } = require('./SkillRouter');
const { SkillEvaluator, DEFAULT_RELEASE_THRESHOLDS } = require('./SkillEvaluator');
const { SkillCreator, bumpMinorVersion } = require('./SkillCreator');
const { SkillComposer } = require('./SkillComposer');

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

    if (options.autoDiscover !== false) {
        try {
            registry.discoverFromFilesystem({ autoRegisterDraft: true });
        } catch (_) {}
    }

    /**
     * Evaluate and activate discovered built-in skills ONLY if they pass SkillEvaluator gates.
     */
    async function bootstrapVerifiedSkills({ executor = null } = {}) {
        registry.discoverFromFilesystem({ autoRegisterDraft: true });
        const all = registry.listSkills({ includeAllStatuses: true });
        const results = [];
        for (const sk of all) {
            if (sk.status === SKILL_STATUS.ACTIVE) {
                results.push({ skillId: sk.id, status: SKILL_STATUS.ACTIVE, skipped: true });
                continue;
            }
            if (sk.status === SKILL_STATUS.DRAFT || sk.status === SKILL_STATUS.TESTING) {
                try {
                    const report = await evaluator.evaluateSkill(sk.id, { executor, autoTransition: true });
                    if (report.passed) {
                        const updated = registry.getSkill(sk.id);
                        if (updated.status === SKILL_STATUS.APPROVED) {
                            registry.transitionStatus(sk.id, SKILL_STATUS.ACTIVE, {
                                evalReport: report,
                                reason: 'Activated after passing SkillEvaluator validation suite'
                            });
                        }
                    }
                    results.push({ skillId: sk.id, passed: report.passed, status: registry.getSkill(sk.id)?.status, metrics: report.metrics });
                } catch (err) {
                    results.push({ skillId: sk.id, passed: false, error: err.message });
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
        bootstrapVerifiedSkills
    };
}

module.exports = {
    createSkillEngine,
    SkillLoader,
    SkillRegistry,
    SkillRouter,
    SkillEvaluator,
    SkillCreator,
    SkillComposer,
    SKILL_STATUS,
    ALLOWED_TRANSITIONS,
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
    bumpMinorVersion
};
