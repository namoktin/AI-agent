/**
 * core/skills/SkillRegistry.js
 * Centralized Skill Registry with strict lifecycle governance, versioning, changelog & rollback.
 *
 * Lifecycle States:
 *   DRAFT -> TESTING -> APPROVED -> ACTIVE -> DEPRECATED
 * Rule: Skills that have NOT passed SkillEvaluator validation CANNOT activate in production.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteJson, readJsonSafe } = require('../harness/HarnessLifecycle');
const { SkillLoader, validateSkillMarkdown } = require('./SkillLoader');

const SKILL_STATUS = Object.freeze({
    DRAFT: 'DRAFT',
    STATIC_AUDIT_PASSED: 'STATIC_AUDIT_PASSED',
    TESTING: 'TESTING',
    RUNTIME_VALIDATED: 'RUNTIME_VALIDATED',
    APPROVED: 'APPROVED',
    ACTIVE: 'ACTIVE',
    DEPRECATED: 'DEPRECATED'
});

const ALLOWED_TRANSITIONS = Object.freeze({
    DRAFT: ['STATIC_AUDIT_PASSED', 'DEPRECATED'],
    STATIC_AUDIT_PASSED: ['TESTING', 'DRAFT', 'DEPRECATED'],
    TESTING: ['RUNTIME_VALIDATED', 'STATIC_AUDIT_PASSED', 'DRAFT', 'DEPRECATED'],
    RUNTIME_VALIDATED: ['APPROVED', 'TESTING', 'DEPRECATED'],
    APPROVED: ['ACTIVE', 'TESTING', 'DEPRECATED'],
    ACTIVE: ['DEPRECATED', 'TESTING'],
    DEPRECATED: ['DRAFT', 'STATIC_AUDIT_PASSED', 'TESTING']
});

function sha256Text(text = '') {
    return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function compareSemver(a = '1.0.0', b = '1.0.0') {
    const pa = String(a).split('.').map(n => Number(n) || 0);
    const pb = String(b).split('.').map(n => Number(n) || 0);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
}

class SkillRegistry {
    /**
     * @param {string} baseDir
     * @param {object} [options]
     */
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.skillsRootDir = path.resolve(options.skillsRootDir || path.join(this.baseDir, 'skills'));
        this.registryDir = path.resolve(options.registryDir || path.join(this.baseDir, 'memory', 'skills_registry'));
        this.registryPath = path.join(this.registryDir, 'registry.json');
        this.loader = options.loader || new SkillLoader();
        this.governance = options.governance || null;

        fs.mkdirSync(this.registryDir, { recursive: true });
    }

    _readStore() {
        const raw = readJsonSafe(this.registryPath, { updatedAt: null, skills: {} });
        return {
            updatedAt: raw?.updatedAt || null,
            skills: (raw && typeof raw.skills === 'object' && raw.skills) ? raw.skills : {}
        };
    }

    _writeStore(store) {
        atomicWriteJson(this.registryPath, {
            updatedAt: new Date().toISOString(),
            skills: store.skills || {}
        });
    }

    /**
     * Discover SKILL.md directories under skillsRootDir at Level 1 only (never loads full bodies).
     * Registers newly discovered skills in DRAFT (or pre-validated ACTIVE ONLY if explicitly verified by eval).
     */
    discoverFromFilesystem({ autoRegisterDraft = true } = {}) {
        if (!fs.existsSync(this.skillsRootDir)) return [];
        const dirs = fs.readdirSync(this.skillsRootDir, { withFileTypes: true })
            .filter(d => d.isDirectory() && !d.name.startsWith('.'))
            .map(d => path.join(this.skillsRootDir, d.name));

        const discovered = [];
        const store = this._readStore();
        let mutated = false;

        for (const dir of dirs) {
            const mdPath = path.join(dir, 'SKILL.md');
            if (!fs.existsSync(mdPath)) continue;
            const meta = this.loader.loadLevel1(dir);
            discovered.push(meta);
            if (autoRegisterDraft && !store.skills[meta.id]) {
                const rawMd = fs.readFileSync(mdPath, 'utf8');
                const evalPath = path.join(dir, 'evals', 'eval_set.json');
                const evalSuite = fs.existsSync(evalPath) ? readJsonSafe(evalPath, null) : null;
                const now = new Date().toISOString();
                store.skills[meta.id] = {
                    id: meta.id,
                    name: meta.name,
                    description: meta.description,
                    version: meta.version,
                    category: meta.category,
                    author: meta.author,
                    createdAt: now,
                    updatedAt: now,
                    triggerConditions: meta.triggerConditions,
                    requiredTools: meta.requiredTools,
                    requiredPermissions: meta.requiredPermissions,
                    dependencies: meta.dependencies,
                    skillDir: meta.skillDir,
                    skillMdPath: meta.skillMdPath,
                    supportingResources: meta.supportingResources,
                    evaluationSuite: evalSuite,
                    successMetrics: {
                        triggerPrecision: null,
                        triggerRecall: null,
                        procedureCompliance: null,
                        taskSuccessRate: null,
                        evidenceQuality: null,
                        outputQuality: null,
                        regressionRate: null,
                        runs: 0,
                        successes: 0
                    },
                    changelog: [{ version: meta.version, at: now, action: 'DISCOVERED_DRAFT', note: 'Registered from filesystem in DRAFT pending SkillEvaluator gate' }],
                    versions: {
                        [meta.version]: {
                            version: meta.version,
                            checksum: sha256Text(rawMd),
                            skillMdSnapshot: rawMd,
                            createdAt: now,
                            metrics: null
                        }
                    },
                    status: SKILL_STATUS.DRAFT,
                    trusted: false,
                    legacyUnverified: false,
                    staticAudit: null,
                    runtimeValidation: null,
                    securitySafe: meta.securitySafe,
                    securityViolations: meta.securityViolations
                };
                mutated = true;
            }
        }

        if (mutated) this._writeStore(store);
        return discovered;
    }

    /**
     * Register a skill from directory or markdown content strictly into DRAFT state.
     */
    registerSkill({ skillDir = null, markdown = null, evaluationSuite = null, author = 'cyber-agent-pro', note = 'Initial registration' } = {}) {
        let targetDir = skillDir ? path.resolve(skillDir) : null;
        let rawMd = markdown;
        if (targetDir && !rawMd) {
            const mdPath = path.join(targetDir, 'SKILL.md');
            if (!fs.existsSync(mdPath)) throw new Error(`Missing SKILL.md at ${mdPath}`);
            rawMd = fs.readFileSync(mdPath, 'utf8');
        }
        const validation = validateSkillMarkdown(rawMd, { strictSections: true });
        if (!validation.valid) {
            throw new Error(`Invalid SKILL.md: ${validation.errors.join('; ')}`);
        }

        const fm = validation.frontmatter;
        const id = String(fm.id || fm.name).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
        if (!targetDir) {
            targetDir = path.join(this.skillsRootDir, id);
            fs.mkdirSync(targetDir, { recursive: true });
            fs.writeFileSync(path.join(targetDir, 'SKILL.md'), rawMd, 'utf8');
        }
        if (evaluationSuite) {
            const evalDir = path.join(targetDir, 'evals');
            fs.mkdirSync(evalDir, { recursive: true });
            fs.writeFileSync(path.join(evalDir, 'eval_set.json'), JSON.stringify(evaluationSuite, null, 2), 'utf8');
        }

        const meta = this.loader.loadLevel1(targetDir);
        const evalPath = path.join(targetDir, 'evals', 'eval_set.json');
        const loadedEval = evaluationSuite || (fs.existsSync(evalPath) ? readJsonSafe(evalPath, null) : null);

        const store = this._readStore();
        const now = new Date().toISOString();
        const version = meta.version || '1.0.0';
        const record = {
            id: meta.id,
            name: meta.name,
            description: meta.description,
            version,
            category: meta.category,
            author: fm.author || author,
            createdAt: store.skills[meta.id]?.createdAt || now,
            updatedAt: now,
            triggerConditions: meta.triggerConditions,
            requiredTools: meta.requiredTools,
            requiredPermissions: meta.requiredPermissions,
            dependencies: meta.dependencies,
            skillDir: meta.skillDir,
            skillMdPath: meta.skillMdPath,
            supportingResources: meta.supportingResources,
            evaluationSuite: loadedEval,
            successMetrics: store.skills[meta.id]?.successMetrics || {
                triggerPrecision: null,
                triggerRecall: null,
                procedureCompliance: null,
                taskSuccessRate: null,
                evidenceQuality: null,
                outputQuality: null,
                regressionRate: null,
                runs: 0,
                successes: 0
            },
            changelog: [
                ...(store.skills[meta.id]?.changelog || []),
                { version, at: now, action: 'REGISTER_DRAFT', note }
            ],
            versions: {
                ...(store.skills[meta.id]?.versions || {}),
                [version]: {
                    version,
                    checksum: sha256Text(rawMd),
                    skillMdSnapshot: rawMd,
                    createdAt: now,
                    metrics: null
                }
            },
            status: SKILL_STATUS.DRAFT,
            trusted: false,
            legacyUnverified: false,
            staticAudit: null,
            runtimeValidation: null,
            securitySafe: true,
            securityViolations: []
        };
        store.skills[meta.id] = record;
        this._writeStore(store);

        if (this.governance) {
            this.governance.logAudit('SKILL_REGISTERED_DRAFT', { skillId: meta.id, version, author: record.author });
        }
        return record;
    }

    getSkill(skillId) {
        const store = this._readStore();
        return store.skills[skillId] || null;
    }

    /**
     * List Level-1 metadata records only (never leaks full SKILL.md snapshots to callers).
     */
    listSkills({ status = null, includeAllStatuses = false } = {}) {
        const store = this._readStore();
        return Object.values(store.skills)
            .filter(s => {
                if (status) return s.status === status;
                if (includeAllStatuses) return true;
                return s.status === SKILL_STATUS.ACTIVE;
            })
            .map(s => ({
                id: s.id,
                name: s.name,
                description: s.description,
                version: s.version,
                category: s.category,
                author: s.author,
                createdAt: s.createdAt,
                updatedAt: s.updatedAt,
                triggerConditions: s.triggerConditions,
                requiredTools: s.requiredTools,
                requiredPermissions: s.requiredPermissions,
                dependencies: s.dependencies,
                skillDir: s.skillDir,
                skillMdPath: s.skillMdPath,
                supportingResources: s.supportingResources,
                successMetrics: s.successMetrics,
                staticAudit: s.staticAudit || null,
                runtimeValidation: s.runtimeValidation || null,
                legacyUnverified: Boolean(s.legacyUnverified),
                status: s.status,
                trusted: Boolean(s.trusted),
                securitySafe: s.securitySafe !== false
            }));
    }

    /**
     * Audit pre-existing ACTIVE skills: if any ACTIVE skill lacks genuine RUNTIME_VALIDATION proof,
     * never delete it abruptly — flag it as LEGACY_UNVERIFIED, keep rollback snapshot intact, and require re-validation.
     */
    flagLegacyUnverifiedSkills() {
        const store = this._readStore();
        const flagged = [];
        let mutated = false;
        for (const rec of Object.values(store.skills)) {
            if (rec.status === SKILL_STATUS.ACTIVE) {
                const hasRealRuntimeProof = Boolean(
                    rec.runtimeValidation
                    && rec.runtimeValidation.validationType === 'RUNTIME_VALIDATION'
                    && rec.runtimeValidation.executionMode === 'RUNTIME_EXECUTED'
                    && rec.runtimeValidation.passed === true
                );
                if (!hasRealRuntimeProof && !rec.legacyUnverified) {
                    rec.legacyUnverified = true;
                    rec.trusted = false;
                    rec.updatedAt = new Date().toISOString();
                    rec.changelog = [
                        ...(rec.changelog || []),
                        {
                            version: rec.version,
                            at: rec.updatedAt,
                            action: 'FLAGGED_LEGACY_UNVERIFIED',
                            note: 'Pre-existing ACTIVE skill lacks RUNTIME_VALIDATION proof; rollback preserved, runtime re-validation required'
                        }
                    ];
                    flagged.push(rec.id);
                    mutated = true;
                }
            }
        }
        if (mutated) this._writeStore(store);
        return flagged;
    }

    /**
     * Transition status strictly along:
     *   DRAFT -> STATIC_AUDIT_PASSED -> TESTING -> RUNTIME_VALIDATED -> APPROVED -> ACTIVE -> DEPRECATED
     * Hard invariant: STATIC_AUDIT_PASSED can NEVER substitute for RUNTIME_VALIDATED / APPROVED / ACTIVE.
     */
    transitionStatus(skillId, nextStatus, { evalReport = null, staticAuditReport = null, reason = '', approver = 'system_evaluator' } = {}) {
        if (!SKILL_STATUS[nextStatus]) {
            throw new Error(`Invalid skill status: ${nextStatus}`);
        }
        const store = this._readStore();
        const rec = store.skills[skillId];
        if (!rec) throw new Error(`Skill not found: ${skillId}`);

        const allowed = ALLOWED_TRANSITIONS[rec.status] || [];
        if (rec.status !== nextStatus && !allowed.includes(nextStatus)) {
            throw new Error(`Forbidden skill transition ${rec.status} -> ${nextStatus} for [${skillId}]`);
        }

        const effectiveStatic = staticAuditReport || (evalReport?.validationType === 'STATIC_AUDIT' ? evalReport : null) || rec.staticAudit;
        const effectiveRuntime = (evalReport?.validationType === 'RUNTIME_VALIDATION' ? evalReport : null) || rec.runtimeValidation;

        if (nextStatus === SKILL_STATUS.STATIC_AUDIT_PASSED) {
            if (!rec.securitySafe) {
                throw new Error(`Cannot pass static audit for unsafe skill [${skillId}]`);
            }
            if (!effectiveStatic || effectiveStatic.validationType !== 'STATIC_AUDIT' || effectiveStatic.passed !== true) {
                throw new Error(`Skill [${skillId}] cannot transition to STATIC_AUDIT_PASSED without passing runStaticAudit()`);
            }
        }

        if (nextStatus === SKILL_STATUS.RUNTIME_VALIDATED || nextStatus === SKILL_STATUS.APPROVED || nextStatus === SKILL_STATUS.ACTIVE) {
            if (!rec.securitySafe) {
                throw new Error(`Cannot runtime-validate/approve/activate unsafe skill [${skillId}]`);
            }
            if (!effectiveRuntime || effectiveRuntime.validationType !== 'RUNTIME_VALIDATION' || effectiveRuntime.executionMode !== 'RUNTIME_EXECUTED' || effectiveRuntime.passed !== true) {
                throw new Error(`Skill [${skillId}] cannot transition to ${nextStatus} without passing RUNTIME_VALIDATION (STATIC_AUDIT_PASSED is not sufficient)`);
            }
            if (nextStatus === SKILL_STATUS.APPROVED && rec.status !== SKILL_STATUS.RUNTIME_VALIDATED && rec.status !== SKILL_STATUS.APPROVED) {
                throw new Error(`Skill [${skillId}] must be RUNTIME_VALIDATED before APPROVED (current: ${rec.status})`);
            }
            if (nextStatus === SKILL_STATUS.ACTIVE && rec.status !== SKILL_STATUS.APPROVED && rec.status !== SKILL_STATUS.ACTIVE) {
                throw new Error(`Skill [${skillId}] must be APPROVED before ACTIVE (current: ${rec.status})`);
            }
        }

        const now = new Date().toISOString();
        const prevStatus = rec.status;
        rec.status = nextStatus;
        rec.updatedAt = now;

        if (staticAuditReport && staticAuditReport.validationType === 'STATIC_AUDIT') {
            rec.staticAudit = {
                validationType: 'STATIC_AUDIT',
                passed: Boolean(staticAuditReport.passed),
                checkedAt: staticAuditReport.timestamp || now,
                triggerPrecision: staticAuditReport.metrics?.triggerPrecision ?? null,
                triggerRecall: staticAuditReport.metrics?.triggerRecall ?? null,
                structuralErrors: staticAuditReport.structuralErrors || [],
                securitySafe: staticAuditReport.securitySafe !== false,
                securityViolations: staticAuditReport.securityViolations || [],
                dependencyCheck: staticAuditReport.dependencyCheck || null,
                scriptCheck: staticAuditReport.scriptCheck || null
            };
        }

        if (evalReport && evalReport.validationType === 'RUNTIME_VALIDATION') {
            rec.lastEvalReport = evalReport;
            rec.runtimeValidation = {
                validationType: 'RUNTIME_VALIDATION',
                executionMode: evalReport.executionMode,
                passed: Boolean(evalReport.passed),
                validatedAt: evalReport.timestamp || now,
                metrics: evalReport.metrics,
                gateFailures: evalReport.gateFailures || [],
                totalTasks: Array.isArray(evalReport.taskResults) ? evalReport.taskResults.length : 0,
                evidenceVerifiedCount: Array.isArray(evalReport.taskResults)
                    ? evalReport.taskResults.filter(t => t.evidenceVerified).length
                    : 0
            };
            rec.successMetrics = {
                ...(rec.successMetrics || {}),
                ...evalReport.metrics
            };
            if (rec.versions?.[rec.version]) {
                rec.versions[rec.version].metrics = evalReport.metrics;
                rec.versions[rec.version].runtimeValidation = rec.runtimeValidation;
            }
            if (evalReport.passed) {
                rec.legacyUnverified = false;
            }
        }

        if (nextStatus === SKILL_STATUS.ACTIVE) {
            rec.trusted = true;
            rec.legacyUnverified = false;
            rec.activatedVersion = rec.version;
        }
        rec.changelog = [
            ...(rec.changelog || []),
            { version: rec.version, at: now, action: `STATUS_${prevStatus}_TO_${nextStatus}`, approver, note: reason || `Transitioned to ${nextStatus}` }
        ];
        store.skills[skillId] = rec;
        this._writeStore(store);

        if (this.governance) {
            this.governance.logAudit('SKILL_STATUS_TRANSITION', { skillId, version: rec.version, from: prevStatus, to: nextStatus, approver });
        }
        return rec;
    }

    /**
     * Stage a candidate new version (vNext) without mutating the currently ACTIVE version on disk until promoted.
     */
    stageNewVersion(skillId, { newVersion, markdown, note = 'Skill evolution candidate' } = {}) {
        const store = this._readStore();
        const rec = store.skills[skillId];
        if (!rec) throw new Error(`Skill not found: ${skillId}`);
        if (!newVersion || compareSemver(newVersion, rec.version) <= 0) {
            throw new Error(`Candidate version (${newVersion}) must be strictly greater than active version (${rec.version})`);
        }
        const validation = validateSkillMarkdown(markdown, { strictSections: true });
        if (!validation.valid) {
            throw new Error(`Candidate v${newVersion} failed SKILL.md validation: ${validation.errors.join('; ')}`);
        }

        const now = new Date().toISOString();
        rec.versions = rec.versions || {};
        rec.versions[newVersion] = {
            version: newVersion,
            parentVersion: rec.version,
            checksum: sha256Text(markdown),
            skillMdSnapshot: markdown,
            createdAt: now,
            status: SKILL_STATUS.TESTING,
            metrics: null,
            note
        };
        rec.pendingCandidateVersion = newVersion;
        rec.updatedAt = now;
        rec.changelog.push({ version: newVersion, at: now, action: 'STAGE_CANDIDATE_VERSION', note });
        this._writeStore(store);
        return rec.versions[newVersion];
    }

    /**
     * Promote a validated candidate version to ACTIVE (preserving prior version snapshot for instant rollback).
     */
    promoteVersion(skillId, candidateVersion, { evalReport, reason = 'Validated improvement with zero regression' } = {}) {
        const store = this._readStore();
        const rec = store.skills[skillId];
        if (!rec) throw new Error(`Skill not found: ${skillId}`);
        const cand = rec.versions?.[candidateVersion];
        if (!cand) throw new Error(`Candidate version ${candidateVersion} not found for [${skillId}]`);
        if (!evalReport || evalReport.passed !== true || evalReport.validationType !== 'RUNTIME_VALIDATION' || evalReport.executionMode !== 'RUNTIME_EXECUTED') {
            throw new Error(`Cannot promote version ${candidateVersion} for [${skillId}]: requires passing RUNTIME_VALIDATION report`);
        }

        const prevVersion = rec.version;
        const now = new Date().toISOString();
        if (rec.skillMdPath && cand.skillMdSnapshot) {
            fs.mkdirSync(path.dirname(rec.skillMdPath), { recursive: true });
            fs.writeFileSync(rec.skillMdPath, cand.skillMdSnapshot, 'utf8');
        }
        const meta = this.loader.loadLevel1(rec.skillDir);
        rec.version = candidateVersion;
        rec.previousVersion = prevVersion;
        rec.activatedVersion = candidateVersion;
        rec.pendingCandidateVersion = null;
        rec.description = meta.description;
        rec.triggerConditions = meta.triggerConditions;
        rec.requiredTools = meta.requiredTools;
        rec.requiredPermissions = meta.requiredPermissions;
        rec.dependencies = meta.dependencies;
        rec.status = SKILL_STATUS.ACTIVE;
        rec.trusted = true;
        rec.lastEvalReport = evalReport;
        rec.successMetrics = { ...(rec.successMetrics || {}), ...evalReport.metrics };
        cand.status = SKILL_STATUS.ACTIVE;
        cand.metrics = evalReport.metrics;
        rec.updatedAt = now;
        rec.changelog.push({ version: candidateVersion, at: now, action: 'PROMOTE_VERSION', fromVersion: prevVersion, note: reason });

        this._writeStore(store);
        if (this.governance) {
            this.governance.logAudit('SKILL_VERSION_PROMOTED', { skillId, fromVersion: prevVersion, toVersion: candidateVersion });
        }
        return rec;
    }

    /**
     * Instant safe rollback to a prior verified version snapshot.
     */
    rollbackSkill(skillId, targetVersion = null, reason = 'Regression rollback') {
        const store = this._readStore();
        const rec = store.skills[skillId];
        if (!rec) throw new Error(`Skill not found: ${skillId}`);
        const rollbackTo = targetVersion || rec.previousVersion;
        if (!rollbackTo || !rec.versions?.[rollbackTo]) {
            throw new Error(`No rollback snapshot available for [${skillId}] (target=${rollbackTo})`);
        }
        const snap = rec.versions[rollbackTo];
        const fromVersion = rec.version;
        const now = new Date().toISOString();
        if (rec.skillMdPath && snap.skillMdSnapshot) {
            fs.writeFileSync(rec.skillMdPath, snap.skillMdSnapshot, 'utf8');
        }
        const meta = this.loader.loadLevel1(rec.skillDir);
        rec.version = rollbackTo;
        rec.activatedVersion = rollbackTo;
        rec.description = meta.description;
        rec.triggerConditions = meta.triggerConditions;
        rec.requiredTools = meta.requiredTools;
        rec.requiredPermissions = meta.requiredPermissions;
        rec.dependencies = meta.dependencies;
        rec.status = SKILL_STATUS.ACTIVE;
        rec.updatedAt = now;
        rec.changelog.push({ version: rollbackTo, at: now, action: 'ROLLBACK_VERSION', fromVersion, note: reason });

        this._writeStore(store);
        if (this.governance) {
            this.governance.logAudit('SKILL_VERSION_ROLLBACK', { skillId, fromVersion, toVersion: rollbackTo, reason });
        }
        return rec;
    }

    recordRuntimeOutcome(skillId, { success = false, evidenceVerified = false, tokens = 0, latencyMs = 0 } = {}) {
        const store = this._readStore();
        const rec = store.skills[skillId];
        if (!rec) return null;
        const m = rec.successMetrics || {};
        m.runs = (m.runs || 0) + 1;
        if (success && evidenceVerified) m.successes = (m.successes || 0) + 1;
        m.liveVerifiedSuccessRate = Math.round(((m.successes || 0) / m.runs) * 10000) / 10000;
        m.lastLatencyMs = Number(latencyMs || 0);
        m.lastTokens = Number(tokens || 0);
        rec.successMetrics = m;
        rec.updatedAt = new Date().toISOString();
        this._writeStore(store);
        return rec;
    }

    loadSkillProgressive(skillId, level = 1, opts = {}) {
        const rec = this.getSkill(skillId);
        if (!rec) throw new Error(`Skill not found: ${skillId}`);
        if (level >= 2 && rec.status !== SKILL_STATUS.ACTIVE && !opts.allowNonActive) {
            throw new Error(`Skill [${skillId}] has status=${rec.status}; only ACTIVE skills can load into production context`);
        }
        if (level === 1) return this.loader.loadLevel1(rec.skillDir);
        if (level === 2) return this.loader.loadLevel2(rec.skillDir, opts);
        return this.loader.loadLevel3(rec.skillDir, opts);
    }
}

module.exports = {
    SkillRegistry,
    SKILL_STATUS,
    ALLOWED_TRANSITIONS
};
