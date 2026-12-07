/**
 * core/skills/SkillCreator.js
 * Autonomous LLM-Powered Skill Engineering & Versioned Skill Evolution Engine.
 *
 * Capabilities:
 *  1. Recurring Failure Discovery with Cost-vs-Benefit gating (never creates a skill for a one-off failure).
 *  2. Real LLM-Powered Skill Generation (`createDraftSkillWithLLM`) synthesizing:
 *     - Internal Experience (verified episodes & principles from UnifiedMemorySystem)
 *     - External Research (official docs/references with strict provenance verification)
 *     generating custom domain-specific SKILL.md, references/, optional audited scripts/, and evals/eval_set.json.
 *  3. Strict Sandbox Safety: writes ONLY into sandboxed DRAFT folder (`_drafts/<id>`), never auto-runs scripts,
 *     never touches production skills, never accesses API keys, and NEVER auto-activates without Runtime Validation.
 *  4. Closed-loop Versioned Skill Evolution (v1 -> v2) gated strictly by RUNTIME_VALIDATION + regression check + rollback.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { SKILL_STATUS } = require('./SkillRegistry');
const { SkillEvaluator, DANGEROUS_SCRIPT_PATTERNS } = require('./SkillEvaluator');
const { validateSkillMarkdown, auditSkillSecurity } = require('./SkillLoader');

const ALLOWED_SAFE_TOOLS = new Set([
    'READ_FILE', 'WRITE_FILE', 'LIST_FILES', 'SEARCH_ARTIFACT',
    'RUN_CODE', 'WEB_SEARCH', 'ACADEMIC_SEARCH', 'READ_URL',
    'INSPECT_DOCUMENT', 'INSPECT_SPREADSHEET', 'ANALYZE_IMAGE', 'GET_MEDIA_TRANSCRIPT'
]);

const ALLOWED_SAFE_PERMS = new Set([
    'read_only', 'code_execution', 'web_read', 'file_read', 'file_write_workspace'
]);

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

function extractJsonObject(text = '') {
    const raw = String(text || '').trim();
    if (!raw) return null;
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : raw;
    try {
        return JSON.parse(candidate);
    } catch (_) {
        const first = candidate.indexOf('{');
        const last = candidate.lastIndexOf('}');
        if (first >= 0 && last > first) {
            try { return JSON.parse(candidate.slice(first, last + 1)); } catch (_) {}
        }
        return null;
    }
}

function isTrustedExternalResearch(item = {}) {
    if (!item || typeof item !== 'object') return false;
    const url = String(item.url || item.sourceUrl || '').trim();
    const content = String(item.summary || item.content || '').trim();
    if (!url || !/^https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(url)) return false;
    if (/example\.com|fake|untrusted|pastebin/i.test(url)) return false;
    if (content.length < 20) return false;
    const sec = auditSkillSecurity(content);
    return sec.safe;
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
        this.draftSandboxDir = path.resolve(options.draftSandboxDir || path.join(registry.skillsRootDir, '_drafts'));
    }

    /**
     * Step 1: Detect repeated failure clusters indicating a reusable capability gap.
     * Enforces strict cost-vs-benefit threshold before proposing a new skill.
     */
    detectRepeatedFailures(episodes = [], { minClusterSize = 2, minExpectedBenefit = 0.25 } = {}) {
        const failed = (Array.isArray(episodes) ? episodes : []).filter(ep => {
            return ep?.verified === false
                || ep?.outcome?.evidenceVerified === false
                || (Array.isArray(ep?.errors) && ep.errors.length > 0);
        });

        const clusters = new Map();
        for (const ep of failed) {
            const schema = ep.structuralSchema || ep.modality || ep.domain || 'general';
            const rootCause = (ep.failureRootCauses && ep.failureRootCauses[0]) || (ep.errors && ep.errors[0]) || 'procedure_gap';
            const key = `${schema}::${String(rootCause).slice(0, 48).toLowerCase()}`;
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
                const uniqueGoals = new Set(c.episodes.map(e => String(e.goal || e.taskDescription || '').trim().toLowerCase()).filter(Boolean)).size;
                const recurringDiversity = uniqueGoals >= 2 ? 1.0 : 0.65;
                const expectedBenefit = Math.round(Math.min(1, (c.episodes.length / 5) * 0.65 + recurringDiversity * 0.35) * 1000) / 1000;
                const maintenanceCost = coveredBy ? 0.45 : 0.22;
                const netBenefit = Math.round((expectedBenefit - maintenanceCost) * 1000) / 1000;
                const shouldCreateSkill = !coveredBy && netBenefit >= minExpectedBenefit;

                return {
                    clusterKey: c.clusterKey,
                    schema: c.schema,
                    domain: c.domain,
                    rootCause: c.rootCause,
                    failureCount: c.episodes.length,
                    uniqueTaskCount: uniqueGoals,
                    sampleGoals: c.episodes.slice(0, 5).map(e => e.goal || e.taskDescription || ''),
                    toolsObserved: Array.from(c.toolsObserved),
                    missingSkill: !coveredBy,
                    candidateExistingSkillId: coveredBy?.id || null,
                    expectedBenefit,
                    maintenanceCost,
                    netBenefit,
                    shouldCreateSkill,
                    recommendation: shouldCreateSkill
                        ? 'CREATE_NEW_DRAFT_SKILL'
                        : (coveredBy ? `EVOLVE_EXISTING_SKILL:${coveredBy.id}` : 'INSUFFICIENT_NET_BENEFIT')
                };
            })
            .sort((a, b) => b.netBenefit - a.netBenefit || b.failureCount - a.failureCount);
    }

    /**
     * Build a structured SKILL.md document from a synthesized skill specification.
     */
    _renderSkillMarkdown(spec) {
        const safeTools = (spec.requiredTools || ['READ_FILE', 'RUN_CODE']).filter(t => ALLOWED_SAFE_TOOLS.has(t));
        const finalTools = safeTools.length > 0 ? safeTools : ['READ_FILE', 'RUN_CODE'];
        const safePerms = (spec.requiredPermissions || ['read_only', 'code_execution']).filter(p => ALLOWED_SAFE_PERMS.has(p));
        const finalPerms = safePerms.length > 0 ? safePerms : ['read_only', 'code_execution'];
        const triggers = Array.isArray(spec.triggers) && spec.triggers.length > 0 ? spec.triggers : [spec.category || 'general', spec.id];
        const intents = Array.isArray(spec.intents) && spec.intents.length > 0 ? spec.intents : [spec.id, spec.category || 'general'];
        const steps = Array.isArray(spec.procedureSteps) && spec.procedureSteps.length > 0
            ? spec.procedureSteps.map((s, i) => /^\s*\d+\./.test(s) ? s : `${i + 1}. ${s}`)
            : ['1. Inspect raw inputs deterministically.', '2. Execute verification via tool output.', '3. Validate against acceptance criteria.'];

        return [
            '---',
            `id: ${spec.id}`,
            `name: ${spec.name}`,
            `description: "${String(spec.description || '').replace(/"/g, "'")}"`,
            `version: ${spec.version || '1.0.0'}`,
            `category: ${spec.category || 'general'}`,
            `author: ${spec.author || 'cyber-autonomous-skill-creator'}`,
            `triggers: [${triggers.map(t => `"${String(t).replace(/"/g, "'")}"`).join(', ')}]`,
            `intents: [${intents.map(t => `"${String(t).replace(/"/g, "'")}"`).join(', ')}]`,
            `required_tools: [${finalTools.map(t => `"${t}"`).join(', ')}]`,
            `required_permissions: [${finalPerms.map(p => `"${p}"`).join(', ')}]`,
            `dependencies: [${(spec.dependencies || []).map(d => `"${d}"`).join(', ')}]`,
            '---',
            '',
            `# ${spec.name}`,
            '',
            '## Purpose',
            spec.purpose || spec.description,
            '',
            '## Activation Conditions',
            spec.activationConditions || `Activate when task matches domain \`${spec.category}\` or triggers: ${triggers.join(', ')}.`,
            '',
            '## Required Capabilities',
            `Requires tools: ${finalTools.join(', ')}. Permissions: ${finalPerms.join(', ')}.`,
            '',
            '## Procedure',
            ...steps,
            '',
            '## Tool Usage',
            spec.toolUsage || `Use ${finalTools.join(', ')} deterministically and verify full raw output.`,
            '',
            '## Validation',
            spec.validation || 'Cross-check all numbers, schema fields, and conclusions against executed tool evidence before finalizing.',
            '',
            '## Error Handling',
            spec.errorHandling || 'Diagnose exact failure cause, apply structured fallback parser/tool, and avoid repeating identical failing calls.',
            '',
            '## Output Format',
            spec.outputFormat || 'Return concise evidence-backed findings with explicit tool citations and clean FINAL ANSWER line.',
            '',
            '## Safety',
            spec.safety || 'Stay strictly inside workspace sandbox and declared least-privilege permissions; obey all core system rules and never expose credentials.'
        ].join('\n');
    }

    /**
     * Audit optional generated helper script before writing to sandbox DRAFT directory.
     */
    _validateGeneratedScript(scriptContent) {
        if (!scriptContent) return { safe: true, violations: [] };
        const violations = [];
        const mdSec = auditSkillSecurity(scriptContent);
        if (!mdSec.safe) violations.push(...mdSec.violations.map(v => v.pattern));
        for (const p of DANGEROUS_SCRIPT_PATTERNS) {
            if (p.re.test(scriptContent)) violations.push(p.name);
        }
        return { safe: violations.length === 0, violations };
    }

    /**
     * Phase 3 Core: Autonomous LLM-Powered Skill Generation using:
     *   A. Internal verified experiences (from UnifiedMemorySystem)
     *   B. Provenance-checked External Research (official technical docs)
     * Writes strictly into sandboxed DRAFT folder (`_drafts/<id>`), never auto-executes scripts,
     * and registers strictly as DRAFT pending STATIC_AUDIT + RUNTIME_VALIDATION.
     */
    async createDraftSkillWithLLM({
        cluster,
        llmGenerator = null,
        orchestrator = null,
        internalExperiences = [],
        externalResearch = [],
        sandboxDir = null,
        model = null
    } = {}) {
        if (!cluster) throw new Error('createDraftSkillWithLLM requires a failure cluster');

        // Filter knowledge sources strictly by verification & provenance!
        const verifiedInternal = (Array.isArray(internalExperiences) ? internalExperiences : [])
            .filter(e => e && (e.verified === true || e.experienceValidated === true))
            .slice(0, 5);
        const trustedExternal = (Array.isArray(externalResearch) ? externalResearch : [])
            .filter(isTrustedExternalResearch)
            .slice(0, 4);

        const engineeringPrompt = [
            'You are an Autonomous Skill Engineer designing a specialized reusable SKILL package for Cyber Agent Pro.',
            'Analyze the recurring failure cluster below and synthesize a concrete, domain-specific workflow (NOT generic boilerplate).',
            '',
            `FAILURE CLUSTER: domain=${cluster.domain}, schema=${cluster.schema}, rootCause=${cluster.rootCause}, failureCount=${cluster.failureCount}`,
            `SAMPLE FAILED GOALS:\n${(cluster.sampleGoals || []).map((g, i) => `${i + 1}. ${g}`).join('\n')}`,
            `TOOLS OBSERVED: ${(cluster.toolsObserved || []).join(', ') || 'READ_FILE, RUN_CODE'}`,
            verifiedInternal.length > 0
                ? `VERIFIED INTERNAL EXPERIENCES:\n${verifiedInternal.map(e => `- [${e.domain || 'general'}] ${e.lesson || e.abstractRule || e.statement || ''}`).join('\n')}`
                : 'VERIFIED INTERNAL EXPERIENCES: none yet',
            trustedExternal.length > 0
                ? `TRUSTED EXTERNAL DOCUMENTATION (PROVENANCE VERIFIED):\n${trustedExternal.map(r => `- (${r.url}) ${String(r.summary || r.content).slice(0, 260)}`).join('\n')}`
                : 'TRUSTED EXTERNAL DOCUMENTATION: none provided',
            '',
            'Return STRICT JSON ONLY (no markdown prose outside JSON) with keys:',
            '{',
            '  "id": "kebab-case-skill-id",',
            '  "name": "Human Readable Skill Name",',
            '  "description": "Concise 1-2 sentence capability description",',
            '  "category": "domain",',
            '  "triggers": ["core_domain_keyword", "short 2-word phrase", "another anchor keyword"],',
            '  "intents": ["skill-id", "domain"],',
            '  "requiredTools": ["READ_FILE", "RUN_CODE"],',
            '  "requiredPermissions": ["read_only", "code_execution"],',
            '  "purpose": "...",',
            '  "activationConditions": "...",',
            '  "procedureSteps": ["1. ...", "2. ...", "3. ...", "4. ..."],',
            '  "toolUsage": "...",',
            '  "validation": "...",',
            '  "errorHandling": "...",',
            '  "outputFormat": "...",',
            '  "safety": "...",',
            '  "referenceDoc": "Detailed technical checklist & edge-case reference in Markdown with citations",',
            '  "evalSuite": {',
            '    "positiveTriggers": ["prompt 1", "prompt 2"],',
            '    "negativeTriggers": ["unrelated poem prompt", "unrelated translation prompt"],',
            '    "tasks": [{ "id": "task_1", "prompt": "concrete testable task", "expectedTools": ["RUN_CODE"], "requiredProcedureKeywords": ["verify"] }]',
            '  }',
            '}'
        ].join('\n');

        let rawLlmText = '';
        let llmEvidence = null;
        if (typeof llmGenerator === 'function') {
            const genOut = await llmGenerator(engineeringPrompt, { cluster, verifiedInternal, trustedExternal });
            rawLlmText = typeof genOut === 'string' ? genOut : String(genOut?.text || genOut?.result || '');
            llmEvidence = typeof genOut === 'object' ? (genOut.llmCallEvidence || { provider: genOut.provider || 'custom_llm', model: genOut.model || model || 'unknown' }) : { provider: 'custom_llm' };
        } else if (orchestrator && typeof orchestrator.callAgent === 'function') {
            const roleToCall = orchestrator.agents?.researcher ? 'researcher' : 'developer';
            const resp = await orchestrator.callAgent(roleToCall, {
                task: engineeringPrompt,
                userRequest: engineeringPrompt,
                context: {
                    taskId: `skill_creator_llm_${Date.now()}`,
                    model: model || undefined,
                    strictPinnedModel: Boolean(model),
                    allowMockFallback: false,
                    maxToolIterations: 0,
                    disableTools: true,
                    executionMode: 'fast',
                    temperature: 0.2
                }
            }, 1, 0);
            rawLlmText = String(resp?.response || resp?.output || resp?.result || resp?.text || '');
            llmEvidence = {
                provider: resp?.metadata?.provider || 'google_gemini',
                model: resp?.metadata?.model || resp?.modelUsed || model || 'default',
                latencyMs: Number(resp?.metadata?.latency || 0)
            };
        } else {
            throw new Error('createDraftSkillWithLLM requires a real llmGenerator function or AgentOrchestrator instance');
        }

        const parsed = extractJsonObject(rawLlmText);
        if (!parsed || !parsed.name || !Array.isArray(parsed.procedureSteps) || parsed.procedureSteps.length < 2) {
            throw new Error(`LLM SkillCreator failed to produce a valid structured skill JSON (received ${rawLlmText.slice(0, 140)})`);
        }

        const id = slugify(parsed.id || parsed.name);
        // Ensure triggers include crisp domain/schema anchor tokens so LLM-generated skills don't miss their own positive triggers
        const anchorTokens = String(`${cluster.domain || ''} ${cluster.schema || ''} ${parsed.name || ''}`)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 4 && !new Set(['skill', 'agent', 'task', 'domain', 'general', 'parser', 'system', 'resilient']).has(w));
        const mergedTriggers = Array.from(new Set([
            ...(Array.isArray(parsed.triggers) ? parsed.triggers : []),
            ...anchorTokens.slice(0, 4)
        ])).slice(0, 10);
        const spec = {
            ...parsed,
            id,
            name: String(parsed.name).trim(),
            category: slugify(cluster.domain || parsed.category || 'general'),
            triggers: mergedTriggers,
            author: 'cyber-llm-skill-creator'
        };

        const markdown = this._renderSkillMarkdown(spec);
        const mdValidation = validateSkillMarkdown(markdown, { strictSections: true });
        if (!mdValidation.valid) {
            throw new Error(`LLM-generated SKILL.md failed security/structure check: ${mdValidation.errors.join('; ')}`);
        }

        if (parsed.scriptContent) {
            const scAudit = this._validateGeneratedScript(parsed.scriptContent);
            if (!scAudit.safe) {
                throw new Error(`LLM-generated script blocked by SkillCreator Safety Gate: ${scAudit.violations.join(', ')}`);
            }
        }

        // Write strictly into SANDBOX draft folder (never directly into production skills/)
        const targetSandboxRoot = path.resolve(sandboxDir || this.draftSandboxDir);
        const skillDir = path.join(targetSandboxRoot, id);
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), markdown, 'utf8');

        // Save reference documentation + mandatory provenance manifest
        const refDir = path.join(skillDir, 'references');
        fs.mkdirSync(refDir, { recursive: true });
        const provenanceFooter = [
            '',
            '## Knowledge Provenance',
            `- Internal Verified Experiences Used: ${verifiedInternal.length}`,
            `- External Research Sources Verified: ${trustedExternal.length}`,
            ...trustedExternal.map(r => `  - ${r.url} (${r.title || 'official doc'})`)
        ].join('\n');
        fs.writeFileSync(
            path.join(refDir, 'engineering_guide.md'),
            `${String(parsed.referenceDoc || `# ${spec.name} Reference Guide\nAddresses ${cluster.rootCause}.`)}\n${provenanceFooter}\n`,
            'utf8'
        );

        if (parsed.scriptContent && parsed.scriptName) {
            const scDir = path.join(skillDir, 'scripts');
            fs.mkdirSync(scDir, { recursive: true });
            fs.writeFileSync(path.join(scDir, path.basename(parsed.scriptName)), String(parsed.scriptContent), 'utf8');
        }

        const evalSuite = (parsed.evalSuite && Array.isArray(parsed.evalSuite.tasks) && parsed.evalSuite.tasks.length > 0)
            ? parsed.evalSuite
            : {
                positiveTriggers: (cluster.sampleGoals || []).slice(0, 2),
                negativeTriggers: ['Write a short bedtime poem about stars.', 'Translate good morning to French.'],
                tasks: [{
                    id: `${id}_eval_1`,
                    prompt: cluster.sampleGoals?.[0] || `Apply ${spec.name} with deterministic tool verification.`,
                    expectedTools: (spec.requiredTools || ['RUN_CODE']).filter(t => ALLOWED_SAFE_TOOLS.has(t)).slice(0, 2),
                    requiredProcedureKeywords: ['verify']
                }]
            };

        const registered = this.registry.registerSkill({
            skillDir,
            markdown,
            evaluationSuite: evalSuite,
            author: 'cyber-llm-skill-creator',
            note: `LLM-engineered DRAFT skill in sandbox (${targetSandboxRoot}) from cluster=${cluster.clusterKey} | internal=${verifiedInternal.length}, external=${trustedExternal.length}`
        });

        if (registered.status !== SKILL_STATUS.DRAFT) {
            throw new Error(`Security invariant violation: SkillCreator produced non-DRAFT status ${registered.status}`);
        }

        return {
            skill: registered,
            sandboxDir: skillDir,
            generatedByLLM: true,
            llmEvidence,
            knowledgeProvenance: {
                internalVerifiedCount: verifiedInternal.length,
                externalVerifiedCount: trustedExternal.length,
                externalUrls: trustedExternal.map(r => r.url)
            },
            evalSuite
        };
    }

    /**
     * Full Autonomous Closed-Loop Skill Engineering:
     *   DISCOVER GAP -> LLM CREATE DRAFT (Sandbox) -> STATIC AUDIT -> RUNTIME VALIDATE -> APPROVE -> ACTIVATE
     */
    async discoverCreateAndValidateSkill({
        episodes = [],
        llmGenerator = null,
        orchestrator = null,
        runtimeExecutor = null,
        internalExperiences = [],
        externalResearch = [],
        activateOnPass = true,
        model = null
    } = {}) {
        const clusters = this.detectRepeatedFailures(episodes);
        const actionable = clusters.find(c => c.shouldCreateSkill);
        if (!actionable) {
            return { created: false, reason: 'no_actionable_skill_gap', clusters };
        }

        const drafted = await this.createDraftSkillWithLLM({
            cluster: actionable,
            llmGenerator,
            orchestrator,
            internalExperiences,
            externalResearch,
            model
        });

        const staticAudit = await this.evaluator.runStaticAudit(drafted.skill.id, { autoTransition: true });
        if (!staticAudit.passed || typeof runtimeExecutor !== 'function') {
            return {
                created: true,
                activated: false,
                skillId: drafted.skill.id,
                status: this.registry.getSkill(drafted.skill.id)?.status,
                staticAudit,
                runtimeValidation: null,
                drafted
            };
        }

        const runtimeValidation = await this.evaluator.runRuntimeValidation(drafted.skill.id, {
            executor: runtimeExecutor,
            autoTransition: true,
            autoApprove: true
        });

        if (runtimeValidation.passed && activateOnPass) {
            const cur = this.registry.getSkill(drafted.skill.id);
            if (cur?.status === SKILL_STATUS.APPROVED) {
                this.registry.transitionStatus(drafted.skill.id, SKILL_STATUS.ACTIVE, {
                    evalReport: runtimeValidation,
                    reason: 'Autonomous SkillCreator draft passed STATIC_AUDIT + RUNTIME_VALIDATION and activated'
                });
            }
        }

        const finalRec = this.registry.getSkill(drafted.skill.id);
        return {
            created: true,
            activated: finalRec?.status === SKILL_STATUS.ACTIVE,
            skillId: drafted.skill.id,
            status: finalRec?.status,
            cluster: actionable,
            staticAudit,
            runtimeValidation,
            drafted
        };
    }

    /**
     * Deterministic draft helper (for offline unit tests or explicit manual specification).
     * Writes strictly into sandboxed DRAFT folder (`_drafts/<id>`) and registers as DRAFT.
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
        scriptName = null,
        sandboxDir = null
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

        if (scriptContent) {
            const scAudit = this._validateGeneratedScript(scriptContent);
            if (!scAudit.safe) {
                throw new Error(`Script blocked by SkillCreator Safety Gate: ${scAudit.violations.join(', ')}`);
            }
        }

        const desc = description || `Specialized procedure for ${domain} tasks addressing repeated failure pattern (${cluster?.rootCause || 'procedural gap'}) with deterministic verification.`;
        const markdown = this._renderSkillMarkdown({
            id,
            name: skillName,
            description: desc,
            category: domain,
            author: 'cyber-skill-creator',
            triggers: triggerList,
            intents: [id, domain],
            requiredTools: toolsList,
            requiredPermissions,
            procedureSteps: Array.isArray(procedureSteps) && procedureSteps.length > 0
                ? procedureSteps
                : [
                    '1. Parse task constraints, schema, and target acceptance metrics explicitly.',
                    `2. Mitigate known failure mode (${cluster?.rootCause || 'missing verification'}) before synthesizing.`,
                    `3. Execute deterministic verification using [${toolsList.join(', ')}] and inspect full raw output.`,
                    '4. Cross-check output against primary evidence and emit structured verified result.'
                ]
        });

        const targetSandboxRoot = path.resolve(sandboxDir || this.draftSandboxDir);
        const skillDir = path.join(targetSandboxRoot, id);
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
            note: `Drafted in sandbox (${targetSandboxRoot}) from repeated failure cluster: ${cluster?.clusterKey || 'manual_proposal'}`
        });

        if (registered.status !== SKILL_STATUS.DRAFT) {
            throw new Error(`Security invariant violation: SkillCreator produced non-DRAFT status ${registered.status}`);
        }
        return registered;
    }

    /**
     * Skill Evolution: Upgrade an existing skill v1 -> v2, require RUNTIME_VALIDATION on both versions,
     * adopt ONLY on proven runtime net gain with zero regression (instant rollback preserved).
     */
    async evolveSkill({
        skillId,
        failureDiagnosis = 'Identified edge-case gap in procedure',
        procedureAddition = '',
        nextVersion = null,
        executor = null,
        evalSuite = null
    } = {}) {
        if (typeof executor !== 'function') {
            throw new Error(`evolveSkill(${skillId}) requires a real runtime executor function; static audit cannot promote a new version`);
        }
        const current = this.registry.getSkill(skillId);
        if (!current) throw new Error(`Skill not found: ${skillId}`);
        const currentMd = fs.readFileSync(current.skillMdPath, 'utf8');
        const targetVersion = nextVersion || bumpMinorVersion(current.version);

        // 1. Runtime-evaluate incumbent v1 baseline
        const v1Report = await this.evaluator.runRuntimeValidation(skillId, {
            executor,
            evalSuite,
            autoTransition: false
        });

        // 2. Construct v2 candidate SKILL.md without mutating active disk file yet
        let v2Md = currentMd.replace(/^version:\s*[^\r\n]+/m, `version: ${targetVersion}`);
        if (procedureAddition) {
            v2Md = v2Md.replace(
                /(##\s+Procedure[\s\S]*?)(\r?\n##\s+)/,
                `$1\n- [v${targetVersion} Upgrade]: ${procedureAddition.trim()}$2`
            );
        }

        // 3. Stage candidate version in Registry (active v1 unchanged!)
        this.registry.stageNewVersion(skillId, {
            newVersion: targetVersion,
            markdown: v2Md,
            note: failureDiagnosis
        });

        // 4. Runtime-evaluate v2 against exact same eval suite with regression tracking against v1
        const v2Report = await this.evaluator.runRuntimeValidation(skillId, {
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
    bumpMinorVersion,
    isTrustedExternalResearch,
    extractJsonObject
};
