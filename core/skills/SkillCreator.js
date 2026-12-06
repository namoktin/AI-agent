/**
 * core/skills/SkillCreator.js
 * Autonomous Skill Creation & Versioned Skill Evolution Engine.
 *
 * Workflow (Skill Creation):
 *  1. Detect repeated failures across episodes
 *  2. Cluster root causes & detect missing specialized procedure
 *  3. Propose new skill specification
 *  4. Generate valid SKILL.md (all 9 required sections), references/, optional scripts/, and evals/eval_set.json
 *  5. Register strictly in DRAFT state (NEVER auto-activates in production!)
 *
 * Workflow (Skill Evolution):
 *  v1 failure -> diagnose -> stage v2 -> run full SkillEvaluator -> compare v1 vs v2 -> promote ONLY on proven net gain (with instant rollback)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { SKILL_STATUS } = require('./SkillRegistry');
const { SkillEvaluator } = require('./SkillEvaluator');

function bumpMinorVersion(ver = '1.0.0') {
    const p = String(ver || '1.0.0').split('.').map(n => Number(n) || 0);
    return `${p[0] || 1}.${(p[1] || 0) + 1}.0`;
}

function slugify(text = '') {
    return String(text || 'custom-skill')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'custom-skill';
}

class SkillCreator {
    /**
     * @param {import('./SkillRegistry').SkillRegistry} registry
     * @param {object} [options]
     */
    constructor(registry, options = {}) {
        if (!registry) throw new Error('SkillCreator requires SkillRegistry');
        this.registry = registry;
        this.evaluator = options.evaluator || new SkillEvaluator(registry);
    }

    /**
     * Step 1-3: Detect repeated failure clusters indicating a missing reusable skill.
     */
    detectRepeatedFailures(episodes = [], { minClusterSize = 2 } = {}) {
        const failed = (Array.isArray(episodes) ? episodes : []).filter(ep => {
            const isFail = ep?.verified === false
                || ep?.outcome?.evidenceVerified === false
                || (Array.isArray(ep?.errors) && ep.errors.length > 0);
            return isFail;
        });

        const clusters = new Map();
        for (const ep of failed) {
            const schema = ep.structuralSchema || ep.modality || ep.domain || 'general';
            const rootCause = (ep.failureRootCauses && ep.failureRootCauses[0]) || (ep.errors && ep.errors[0]) || 'procedure_gap';
            const key = `${schema}::${String(rootCause).slice(0, 40).toLowerCase()}`;
            if (!clusters.has(key)) {
                clusters.set(key, {
                    clusterKey: key,
                    schema,
                    domain: ep.domain || 'general',
                    rootCause,
                    episodes: [],
                    toolsObserved: new Set()
                });
            }
            const c = clusters.get(key);
            c.episodes.push(ep);
            for (const t of (ep.toolsUsed || [])) c.toolsObserved.add(t);
        }

        const existingSkills = this.registry.listSkills({ includeAllStatuses: true });
        return Array.from(clusters.values())
            .filter(c => c.episodes.length >= minClusterSize)
            .map(c => {
                const coveredBy = existingSkills.find(s =>
                    s.category === c.domain
                    || (s.triggerConditions?.domains || []).includes(c.domain)
                );
                return {
                    clusterKey: c.clusterKey,
                    schema: c.schema,
                    domain: c.domain,
                    rootCause: c.rootCause,
                    failureCount: c.episodes.length,
                    sampleGoals: c.episodes.slice(0, 4).map(e => e.goal || e.taskDescription || ''),
                    toolsObserved: Array.from(c.toolsObserved),
                    missingSkill: !coveredBy,
                    candidateExistingSkillId: coveredBy?.id || null
                };
            })
            .sort((a, b) => b.failureCount - a.failureCount);
    }

    /**
     * Step 4-10: Draft a complete SKILL.md + references + eval_set.json and register strictly as DRAFT.
     */
    createDraftSkillFromCluster({
        cluster = null,
        name = null,
        description = null,
        category = null,
        triggers = null,
        requiredTools = null,
        requiredPermissions = ['read_only', 'code_execution'],
        procedureSteps = null,
        evalSuite = null,
        referenceNote = null,
        scriptContent = null,
        scriptName = null
    } = {}) {
        const domain = category || cluster?.domain || 'general';
        const skillName = name || `${domain}-${slugify(cluster?.schema || 'specialist')}`;
        const id = slugify(skillName);
        const triggerList = Array.isArray(triggers) && triggers.length > 0
            ? triggers
            : Array.from(new Set([domain, ...(String(cluster?.schema || '').toLowerCase().split('_').filter(w => w.length >= 3))]));
        const toolsList = Array.isArray(requiredTools) && requiredTools.length > 0
            ? requiredTools
            : (cluster?.toolsObserved?.length > 0 ? cluster.toolsObserved : ['READ_FILE', 'RUN_CODE']);

        const steps = Array.isArray(procedureSteps) && procedureSteps.length > 0
            ? procedureSteps
            : [
                '1. Parse task constraints, schema, and target acceptance metrics explicitly.',
                `2. Mitigate known failure mode (${cluster?.rootCause || 'missing verification'}) before synthesizing.`,
                `3. Execute deterministic verification using [${toolsList.join(', ')}] and inspect full raw output.`,
                '4. Cross-check output against primary evidence and emit structured verified result.'
            ];

        const desc = description || `Specialized procedure for ${domain} tasks addressing repeated failure pattern (${cluster?.rootCause || 'procedural gap'}) with deterministic verification.`;
        const markdown = [
            '---',
            `id: ${id}`,
            `name: ${skillName}`,
            `description: "${desc.replace(/"/g, "'")}"`,
            'version: 1.0.0',
            `category: ${domain}`,
            'author: cyber-skill-creator',
            `triggers: [${triggerList.map(t => `"${t}"`).join(', ')}]`,
            `intents: ["${id}", "${domain}"]`,
            `required_tools: [${toolsList.map(t => `"${t}"`).join(', ')}]`,
            `required_permissions: [${requiredPermissions.map(p => `"${p}"`).join(', ')}]`,
            'dependencies: []',
            '---',
            '',
            `# ${skillName}`,
            '',
            '## Purpose',
            desc,
            '',
            '## Activation Conditions',
            `Activate when task belongs to domain \`${domain}\` or matches triggers: ${triggerList.join(', ')}.`,
            '',
            '## Required Capabilities',
            `Requires tools: ${toolsList.join(', ')}. Permissions: ${requiredPermissions.join(', ')}.`,
            '',
            '## Procedure',
            ...steps,
            '',
            '## Tool Usage',
            `Prefer deterministic execution (${toolsList.join(', ')}) over unverified guesses. Never fabricate tool output.`,
            '',
            '## Validation',
            'Verify all numeric outputs, file artifacts, and citations against executed tool evidence before concluding.',
            '',
            '## Error Handling',
            `On failure (${cluster?.rootCause || 'runtime error'}), diagnose exact root cause, switch fallback parser/tool, and retry within budget.`,
            '',
            '## Output Format',
            'Return concise verified findings with explicit evidence references and clean FINAL ANSWER line when required.',
            '',
            '## Safety',
            'Operate strictly within workspace and permission boundaries; obey all core system rules and never leak credentials.'
        ].join('\n');

        const skillDir = path.join(this.registry.skillsRootDir, id);
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), markdown, 'utf8');

        if (referenceNote) {
            const refDir = path.join(skillDir, 'references');
            fs.mkdirSync(refDir, { recursive: true });
            fs.writeFileSync(path.join(refDir, 'failure_notes.md'), String(referenceNote), 'utf8');
        }
        if (scriptContent && scriptName) {
            const scDir = path.join(skillDir, 'scripts');
            fs.mkdirSync(scDir, { recursive: true });
            fs.writeFileSync(path.join(scDir, path.basename(scriptName)), String(scriptContent), 'utf8');
        }

        const defaultEval = evalSuite || {
            positiveTriggers: (cluster?.sampleGoals?.length > 0 ? cluster.sampleGoals.slice(0, 2) : [`Run ${domain} analysis with ${triggerList[0]}`]),
            negativeTriggers: ['Tell me a short bedtime poem about clouds and rain.', 'Translate hello world to Spanish.'],
            tasks: [
                {
                    id: `${id}_eval_1`,
                    prompt: cluster?.sampleGoals?.[0] || `Execute ${domain} workflow with deterministic verification.`,
                    expectedTools: toolsList.slice(0, 2),
                    requiredProcedureKeywords: ['verify', 'deterministic']
                }
            ]
        };

        const registered = this.registry.registerSkill({
            skillDir,
            markdown,
            evaluationSuite: defaultEval,
            author: 'cyber-skill-creator',
            note: `Drafted automatically from repeated failure cluster: ${cluster?.clusterKey || 'manual_proposal'}`
        });

        // Hard invariant: SkillCreator NEVER activates directly into production!
        if (registered.status !== SKILL_STATUS.DRAFT) {
            throw new Error(`Security invariant violation: SkillCreator produced non-DRAFT status ${registered.status}`);
        }
        return registered;
    }

    /**
     * Skill Evolution (4.7): Upgrade an existing skill v1 -> v2, compare full evals, adopt ONLY on proven improvement.
     */
    async evolveSkill({
        skillId,
        failureDiagnosis = 'Identified edge-case gap in procedure',
        procedureAddition = '',
        nextVersion = null,
        executor = null,
        evalSuite = null
    } = {}) {
        const current = this.registry.getSkill(skillId);
        if (!current) throw new Error(`Skill not found: ${skillId}`);
        const currentMd = fs.readFileSync(current.skillMdPath, 'utf8');
        const targetVersion = nextVersion || bumpMinorVersion(current.version);

        // 1. Evaluate incumbent v1 baseline
        const v1Report = await this.evaluator.evaluateSkill(skillId, {
            executor,
            evalSuite,
            autoTransition: false
        });

        // 2. Construct v2 candidate SKILL.md without touching active disk file yet
        let v2Md = currentMd.replace(/^version:\s*[^\r\n]+/m, `version: ${targetVersion}`);
        if (procedureAddition) {
            v2Md = v2Md.replace(
                /(##\s+Procedure[\s\S]*?)(\r?\n##\s+)/,
                `$1\n- [v${targetVersion} Upgrade]: ${procedureAddition.trim()}$2`
            );
        }

        // 3. Stage candidate version in Registry (status=TESTING; active v1 unchanged!)
        this.registry.stageNewVersion(skillId, {
            newVersion: targetVersion,
            markdown: v2Md,
            note: failureDiagnosis
        });

        // 4. Evaluate v2 against exact same eval suite with regression tracking against v1
        const v2Report = await this.evaluator.evaluateSkill(skillId, {
            executor,
            evalSuite,
            candidateMarkdown: v2Md,
            baselineResults: v1Report.taskResults,
            autoTransition: false
        });

        const comparison = this.evaluator.compareVersions(v1Report, v2Report);
        if (comparison.improved) {
            const promoted = this.registry.promoteVersion(skillId, targetVersion, {
                evalReport: v2Report,
                reason: comparison.reason
            });
            return {
                evolved: true,
                adopted: true,
                fromVersion: current.version,
                toVersion: promoted.version,
                v1Report,
                v2Report,
                comparison
            };
        }

        return {
            evolved: false,
            adopted: false,
            fromVersion: current.version,
            candidateVersion: targetVersion,
            v1Report,
            v2Report,
            comparison
        };
    }
}

module.exports = {
    SkillCreator,
    bumpMinorVersion
};
