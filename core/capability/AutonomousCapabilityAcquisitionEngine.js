/**
 * core/capability/AutonomousCapabilityAcquisitionEngine.js
 * Central Autonomous Capability Acquisition Engine (ACAE) — Phases 1–9.
 *
 * Full End-to-End Lifecycle:
 *   DETECTED -> RESEARCHING -> DESIGNING -> BUILDING -> DRAFT -> TESTING -> VERIFIED -> ACTIVE
 *   Failure states: FAILED | REJECTED | BLOCKED | DEPRECATED | ROLLED_BACK
 *
 * Reuses existing Cyber Agent Pro subsystems:
 *  - SkillRegistry & SkillComposer (versioned packaging & registration — never overwrites!)
 *  - UnifiedMemorySystem (long-term semantic/episodic capability memory)
 *  - RecursiveHarnessOptimizer (post-acquisition trace feedback & improvement lessons)
 *  - AgentOrchestrator (_callModelApi + ModelRouter for real LLM research, codegen & repair)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { CapabilityGapDetector, GAP_TYPES, ACQUISITION_DECISIONS } = require('./CapabilityGapDetector');
const { CapabilitySandbox, DependencyManager } = require('./CapabilitySandbox');
const { CapabilityResearcherDesigner } = require('./CapabilityResearcherDesigner');
const { AutonomousToolBuilder } = require('./AutonomousToolBuilder');
const { CapabilityEvaluator } = require('./CapabilityEvaluator');

const CAPABILITY_LIFECYCLE_STATES = Object.freeze({
    DETECTED: 'DETECTED',
    RESEARCHING: 'RESEARCHING',
    DESIGNING: 'DESIGNING',
    BUILDING: 'BUILDING',
    DRAFT: 'DRAFT',
    TESTING: 'TESTING',
    VERIFIED: 'VERIFIED',
    ACTIVE: 'ACTIVE',
    FAILED: 'FAILED',
    REJECTED: 'REJECTED',
    BLOCKED: 'BLOCKED',
    DEPRECATED: 'DEPRECATED',
    ROLLED_BACK: 'ROLLED_BACK'
});

function atomicWriteJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
        return fallback;
    }
}

function bumpMinor(ver = '1.0.0') {
    const parts = String(ver || '1.0.0').split('.').map(n => Number(n) || 0);
    return `${parts[0] || 1}.${(parts[1] || 0) + 1}.0`;
}

class AutonomousCapabilityAcquisitionEngine {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.storeDir = path.resolve(options.storeDir || path.join(this.baseDir, 'memory', 'capability'));
        this.packagesDir = path.resolve(options.packagesDir || path.join(this.storeDir, 'packages'));
        this.registryPath = path.join(this.storeDir, 'acquired_skills.json');
        this.memoryPath = path.join(this.storeDir, 'capability_memory.json');

        this.skillRegistry = options.skillRegistry || null;
        this.memorySystem = options.memorySystem || null;
        this.recursiveOptimizer = options.recursiveOptimizer || null;
        this.observability = options.observability || null;
        this.enterpriseGovernance = options.enterpriseGovernance || null;

        this.dependencyManager = options.dependencyManager || new DependencyManager();
        this.sandbox = options.sandbox || new CapabilitySandbox(this.baseDir, {
            dependencyManager: this.dependencyManager,
            auditLogPath: path.join(this.storeDir, 'sandbox_audit.jsonl')
        });
        this.gapDetector = new CapabilityGapDetector({ skillRegistry: this.skillRegistry });
        this.researcher = new CapabilityResearcherDesigner({
            dependencyManager: this.dependencyManager,
            callModelFn: options.callModelFn || null,
            webSearchFn: options.webSearchFn || null
        });
        this.builder = new AutonomousToolBuilder({
            callModelFn: options.callModelFn || null,
            sandbox: this.sandbox
        });
        this.evaluator = new CapabilityEvaluator({
            sandbox: this.sandbox,
            dependencyManager: this.dependencyManager
        });

        // Safety & Anti-Loop Budgets
        this.maxAcquisitionAttempts = Math.max(1, Math.min(4, Number(options.maxAcquisitionAttempts || 2)));
        this.maxRepairIterations = Math.max(1, Math.min(3, Number(options.maxRepairIterations || 2)));
        this.maxTokensPerAcquisition = Number(options.maxTokensPerAcquisition || 40000);
        this.circuitBreakerThreshold = Number(options.circuitBreakerThreshold || 3);
        this._consecutiveFailures = new Map();
        this.pinnedModel = options.pinnedModel || null;
    }

    /**
     * Wire live AgentOrchestrator (_callModelApi + ModelRouter + SkillRegistry + Memory + RecursiveHarnessOptimizer).
     */
    bindOrchestrator(orchestrator, { pinnedModel = null } = {}) {
        if (!orchestrator) return this;
        this.orchestrator = orchestrator;
        if (pinnedModel) this.pinnedModel = pinnedModel;
        if (orchestrator.skillRegistry) {
            this.skillRegistry = orchestrator.skillRegistry;
            this.gapDetector.skillRegistry = orchestrator.skillRegistry;
        }
        if (orchestrator.memorySystem) this.memorySystem = orchestrator.memorySystem;
        if (orchestrator.recursiveOptimizer) this.recursiveOptimizer = orchestrator.recursiveOptimizer;
        if (orchestrator.observability) this.observability = orchestrator.observability;
        if (orchestrator.enterpriseGovernance) this.enterpriseGovernance = orchestrator.enterpriseGovernance;

        if (typeof orchestrator._callModelApi === 'function') {
            const liveCallFn = async ({ prompt, temperature = 0.2, maxOutputTokens = 3072 }) => {
                const body = {
                    contents: [{ role: 'user', parts: [{ text: prompt }] }],
                    generationConfig: { temperature, maxOutputTokens }
                };
                const models = Array.from(new Set([
                    this.pinnedModel,
                    orchestrator.defaultModel,
                    'gemini-3.5-flash-lite',
                    'gemini-3.5-flash'
                ].filter(Boolean)));
                for (const m of models) {
                    for (let attempt = 0; attempt < 4; attempt++) {
                        const res = await orchestrator._callModelApi({
                            modelName: m,
                            requestBody: body,
                            timeoutMs: 45000,
                            maxApiRetries: 3
                        });
                        if (res && res.ok) {
                            const data = await res.json();
                            const parts = data?.candidates?.[0]?.content?.parts || [];
                            const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('\n').trim()
                                || parts.filter(p => p.text).map(p => p.text).join('\n').trim();
                            const usage = data?.usageMetadata || {};
                            const totalTokens = Number(usage.totalTokenCount || Math.ceil((prompt.length + text.length) / 3.8));
                            return { text, tokenUsage: { totalTokens }, modelUsed: m };
                        }
                        if (res && (res.status === 429 || res.status === 503)) {
                            if (typeof orchestrator.rotateApiKey === 'function') orchestrator.rotateApiKey();
                            await new Promise(r => setTimeout(r, 1600 * (attempt + 1)));
                            continue;
                        }
                        break;
                    }
                }
                throw new Error('All live model candidates failed during ACAE call');
            };
            this.researcher.setModelCaller(liveCallFn);
            this.builder.setModelCaller(liveCallFn);
        }
        return this;
    }

    // =========================================================================
    // PERSISTENT ACQUIRED SKILL REGISTRY + VERSIONING + ROLLBACK
    // =========================================================================
    _readAcquiredRegistry() {
        return readJsonSafe(this.registryPath, { skills: {} }).skills || {};
    }

    _writeAcquiredRegistry(skills) {
        atomicWriteJson(this.registryPath, { updatedAt: new Date().toISOString(), skills });
    }

    listAcquiredSkills({ status = null, tenantId = null } = {}) {
        return Object.values(this._readAcquiredRegistry()).filter(s => {
            if (status && s.status !== status) return false;
            if (tenantId && s.tenantId && s.tenantId !== 'shared' && s.tenantId !== tenantId) return false;
            return true;
        });
    }

    getAcquiredSkill(skillId, { tenantId = null } = {}) {
        const sk = this._readAcquiredRegistry()[skillId] || null;
        if (!sk) return null;
        if (tenantId && sk.tenantId && sk.tenantId !== 'shared' && sk.tenantId !== tenantId) return null;
        return sk;
    }

    /**
     * Roll back an upgraded acquired skill to its previous verified version (zero silent data loss).
     */
    rollbackSkillVersion(skillId, targetVersion = null, reason = 'Manual or regression rollback') {
        const reg = this._readAcquiredRegistry();
        const rec = reg[skillId];
        if (!rec || !Array.isArray(rec.versions) || rec.versions.length < 2) {
            throw new Error(`No previous version available to rollback for [${skillId}]`);
        }
        const prevVer = targetVersion
            ? rec.versions.find(v => v.version === targetVersion)
            : rec.versions[rec.versions.length - 2];
        if (!prevVer) throw new Error(`Target version [${targetVersion}] not found for [${skillId}]`);

        const oldActive = rec.version;
        rec.version = prevVer.version;
        rec.packageDir = prevVer.packageDir;
        rec.entrypoint = prevVer.entrypoint;
        rec.language = prevVer.language;
        rec.evaluatorKind = prevVer.evaluatorKind;
        rec.status = CAPABILITY_LIFECYCLE_STATES.ACTIVE;
        rec.rollbackHistory = [
            ...(rec.rollbackHistory || []),
            { fromVersion: oldActive, toVersion: prevVer.version, reason, at: new Date().toISOString() }
        ];
        rec.updatedAt = new Date().toISOString();
        reg[skillId] = rec;
        this._writeAcquiredRegistry(reg);

        this.recordCapabilityMemory({
            capabilityName: skillId,
            episodeType: 'ROLLBACK',
            status: CAPABILITY_LIFECYCLE_STATES.ROLLED_BACK,
            version: oldActive,
            rolledBackTo: prevVer.version,
            lesson: `Rolled back ${skillId} from ${oldActive} to ${prevVer.version}: ${reason}`
        });
        return rec;
    }

    // =========================================================================
    // PHASE 7: LONG-TERM CAPABILITY MEMORY (EXTENDS UNIFIED MEMORY)
    // =========================================================================
    _readCapabilityMemory() {
        return readJsonSafe(this.memoryPath, { episodes: [] }).episodes || [];
    }

    recordCapabilityMemory(episode) {
        const list = this._readCapabilityMemory();
        const env = this.dependencyManager.inspectEnvironment();
        const entry = {
            episodeId: `cap_ep_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            at: new Date().toISOString(),
            hostSignature: `${env.platform}|node=${env.cmds.node}|py=${env.cmds.python}|ffmpeg=${env.cmds.ffmpeg}`,
            confidence: Number(episode.confidence ?? (episode.status === 'ACTIVE' ? 0.90 : 0.35)),
            ...episode
        };
        list.push(entry);
        atomicWriteJson(this.memoryPath, { updatedAt: entry.at, episodes: list.slice(-300) });

        // Also mirror verified lessons into existing UnifiedMemorySystem if attached!
        if (this.memorySystem && typeof this.memorySystem.recordEpisode === 'function' && entry.status === 'ACTIVE') {
            try {
                this.memorySystem.recordEpisode({
                    taskId: entry.episodeId,
                    domain: entry.domain || 'capability_acquisition',
                    goal: `Acquire & verify executable skill [${entry.capabilityName}@${entry.version}]`,
                    strategyUsed: `ACAE_${entry.generationSource || 'BUILD'}`,
                    success: true,
                    evidenceVerified: true,
                    evidenceScore: Number(entry.verificationScore || 0.95),
                    lesson: entry.lesson || `Reusable executable skill [${entry.capabilityName}] verified in sandbox.`
                });
            } catch (_) {}
        }
        return entry;
    }

    retrieveCapabilityMemory({ capabilityName = null, query = '', includeFailures = true, checkCompatibility = true } = {}) {
        const list = this._readCapabilityMemory();
        const env = checkCompatibility ? this.dependencyManager.inspectEnvironment() : null;
        const currentSig = env ? `${env.platform}|node=${env.cmds.node}|py=${env.cmds.python}|ffmpeg=${env.cmds.ffmpeg}` : null;
        const qTokens = String(query || capabilityName || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);

        return list
            .filter(ep => {
                if (!includeFailures && ['FAILED', 'REJECTED', 'ROLLED_BACK'].includes(ep.status)) return false;
                if (capabilityName && ep.capabilityName === capabilityName) return true;
                if (qTokens.length === 0) return true;
                const hay = `${ep.capabilityName} ${ep.domain || ''} ${ep.lesson || ''}`.toLowerCase();
                return qTokens.some(t => hay.includes(t));
            })
            .map(ep => ({
                ...ep,
                environmentCompatible: currentSig ? (ep.hostSignature === currentSig) : true
            }))
            .sort((a, b) => (Number(b.confidence || 0) - Number(a.confidence || 0)));
    }

    // =========================================================================
    // PHASE 6: SKILL PACKAGING & REGISTRATION (NEVER OVERWRITES!)
    // =========================================================================
    _packageAndActivateSkill({ gap, researchResult, artifact, evalReport, tenantId = 'default' }) {
        const reg = this._readAcquiredRegistry();
        const existing = reg[gap.capabilityName];
        const nextVersion = existing ? bumpMinor(existing.version) : '1.0.0';
        const pkgDir = path.join(this.packagesDir, gap.capabilityName, `v${nextVersion}`);
        fs.mkdirSync(path.join(pkgDir, 'tests'), { recursive: true });

        // Write executable implementation, tests, schemas, manifest, verification report, version & security metadata, SKILL.md
        for (const [fName, content] of Object.entries(artifact.files)) {
            const target = fName.startsWith('test_') ? path.join(pkgDir, 'tests', fName) : path.join(pkgDir, fName);
            fs.writeFileSync(target, content, 'utf8');
        }
        // Also keep test runner at pkgDir root for instant re-validation
        const testFileName = artifact.language === 'python' ? 'test_skill.py' : 'test_skill.js';
        if (artifact.files[testFileName]) {
            fs.writeFileSync(path.join(pkgDir, testFileName), artifact.files[testFileName], 'utf8');
        }

        const versionMeta = {
            skillId: gap.capabilityName,
            version: nextVersion,
            previousVersion: existing?.version || null,
            generationSource: artifact.generationSource,
            researchSource: researchResult.researchSource,
            composedFrom: researchResult.design?.composedFrom || [],
            createdAt: new Date().toISOString()
        };
        const securityMeta = {
            isolationMode: evalReport.isolationMode,
            dockerAvailable: evalReport.dockerAvailable,
            allowNetwork: false,
            staticSecurityPassed: Boolean(evalReport.layers?.staticSecurity?.passed),
            dependenciesValidated: Boolean(evalReport.layers?.dependencies?.valid),
            tenantScope: tenantId
        };
        const skillMd = `---
name: ${gap.capabilityName}
version: ${nextVersion}
description: Autonomously acquired executable capability for ${gap.capabilityName} (${artifact.language})
domain: ${gap.domain || 'general'}
executionMode: TOOL_ASSISTED
requiredTools: ${JSON.stringify(gap.requiredTools || [])}
requiredPermissions: ["sandbox_exec"]
---

## Purpose
${gap.userObjective}

## Procedure
${(researchResult.design?.workflowSteps || []).map(s => `- ${s}`).join('\n')}

## Verification
- Verified independently in \`${evalReport.isolationMode}\` (score=${evalReport.score}, latency=${evalReport.latencyMs}ms).
- Generation source: \`${artifact.generationSource}\`.

## Limitations
- Executes inside isolated sandbox without network access unless explicitly allowlisted.
- Docker available at verification time: \`${evalReport.dockerAvailable}\`.
`;
        fs.writeFileSync(path.join(pkgDir, 'SKILL.md'), skillMd, 'utf8');
        fs.writeFileSync(path.join(pkgDir, 'verification_report.json'), JSON.stringify(evalReport, null, 2), 'utf8');
        fs.writeFileSync(path.join(pkgDir, 'version_metadata.json'), JSON.stringify(versionMeta, null, 2), 'utf8');
        fs.writeFileSync(path.join(pkgDir, 'security_metadata.json'), JSON.stringify(securityMeta, null, 2), 'utf8');

        const versionEntry = {
            version: nextVersion,
            packageDir: pkgDir,
            entrypoint: artifact.entrypoint,
            language: artifact.language,
            evaluatorKind: artifact.evaluatorKind,
            verificationScore: evalReport.score,
            generationSource: artifact.generationSource,
            createdAt: versionMeta.createdAt
        };

        const record = {
            id: gap.capabilityName,
            capabilityName: gap.capabilityName,
            domain: gap.domain || 'general',
            tenantId,
            version: nextVersion,
            status: CAPABILITY_LIFECYCLE_STATES.ACTIVE,
            packageDir: pkgDir,
            executablePath: path.join(pkgDir, artifact.entrypoint),
            entrypoint: artifact.entrypoint,
            language: artifact.language,
            evaluatorKind: artifact.evaluatorKind,
            composedFrom: versionMeta.composedFrom,
            generationSource: artifact.generationSource,
            lastVerificationScore: evalReport.score,
            reuseCount: existing ? Number(existing.reuseCount || 0) : 0,
            versions: [...(existing?.versions || []), versionEntry],
            rollbackHistory: existing?.rollbackHistory || [],
            createdAt: existing?.createdAt || versionMeta.createdAt,
            updatedAt: versionMeta.createdAt
        };

        reg[gap.capabilityName] = record;
        this._writeAcquiredRegistry(reg);

        // Also register in core SkillRegistry when available so SkillComposer discovers it!
        if (this.skillRegistry && typeof this.skillRegistry.registerSkill === 'function') {
            try {
                this.skillRegistry.registerSkill({
                    id: gap.capabilityName,
                    name: gap.capabilityName,
                    version: nextVersion,
                    description: `Executable ACAE skill (${artifact.language}) for ${gap.capabilityName}`,
                    domain: gap.domain || 'general',
                    skillFilePath: path.join(pkgDir, 'SKILL.md'),
                    executablePath: record.executablePath,
                    status: 'ACTIVE',
                    metadata: { acquiredByACAE: true, version: nextVersion, verificationScore: evalReport.score }
                });
            } catch (_) {}
        }

        return record;
    }

    // =========================================================================
    // DIRECT SANDBOX EXECUTION OF AN ACTIVATED ACQUIRED SKILL (REUSE!)
    // =========================================================================
    executeAcquiredSkill(skillId, inputPayload = {}, { tenantId = 'default', keepOutputDir = null, timeoutMs = 35000 } = {}) {
        const skill = this.getAcquiredSkill(skillId, { tenantId });
        if (!skill || skill.status !== CAPABILITY_LIFECYCLE_STATES.ACTIVE) {
            throw new Error(`Acquired skill [${skillId}] is not ACTIVE or inaccessible for tenant [${tenantId}]`);
        }

        // Load packaged executable + any composed sub-skill scripts
        const files = {};
        if (fs.existsSync(skill.executablePath)) {
            files[skill.entrypoint] = fs.readFileSync(skill.executablePath, 'utf8');
        }
        for (const subId of (skill.composedFrom || [])) {
            const sub = this.getAcquiredSkill(subId, { tenantId });
            if (sub && fs.existsSync(sub.executablePath)) {
                const alias = subId === 'audio-narration' ? 'subskill_audio.py' : (subId === 'subtitle-generation' ? 'subskill_subtitles.py' : `subskill_${subId}.${sub.language === 'python' ? 'py' : 'js'}`);
                files[alias] = fs.readFileSync(sub.executablePath, 'utf8');
            }
        }

        const run = this.sandbox.executeIsolated({
            language: skill.language,
            entrypoint: skill.entrypoint,
            files,
            inputJson: inputPayload,
            timeoutMs,
            allowNetwork: false,
            tenantId,
            keepOutputDir
        });

        // Update reuse count & memory telemetry
        if (run.ok) {
            const reg = this._readAcquiredRegistry();
            if (reg[skillId]) {
                reg[skillId].reuseCount = Number(reg[skillId].reuseCount || 0) + 1;
                reg[skillId].lastUsedAt = new Date().toISOString();
                this._writeAcquiredRegistry(reg);
            }
        }
        return {
            skillId,
            version: skill.version,
            reused: true,
            ...run
        };
    }

    // =========================================================================
    // FULL END-TO-END AUTONOMOUS CAPABILITY ACQUISITION PIPELINE
    // =========================================================================
    async acquireAndExecute({
        userRequest,
        taskInputs = null,
        skillPlan = null,
        toolErrors = [],
        tenantId = 'default',
        permissions = ['sandbox_read', 'sandbox_write', 'sandbox_exec'],
        useLlm = true,
        allowBlueprintFallback = true,
        keepOutputDir = null,
        signal = null
    } = {}) {
        const traceId = `acae_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const tStart = Date.now();
        const transitions = [];
        const logState = (state, detail = {}) => transitions.push({ state, at: new Date().toISOString(), ...detail });

        const envInventory = this.dependencyManager.inspectEnvironment();
        const acquiredSkills = this.listAcquiredSkills({ tenantId });

        // 1. DETECT CAPABILITY GAP + DECISION ENGINE
        const gap = this.gapDetector.detectGap({
            userRequest,
            skillPlan,
            toolErrors,
            envInventory,
            permissions,
            acquiredSkills
        });
        const decision = this.gapDetector.decideAcquisitionAction(gap);

        // Case A: Routine task (no executable gap) -> pass through to standard orchestrator!
        if (decision.action === ACQUISITION_DECISIONS.NO_GAP_STANDARD_EXECUTION) {
            return { handled: false, traceId, action: decision.action, gap, decision, transitions };
        }

        // Case B: Already have verified ACTIVE skill -> REUSE IMMEDIATELY! (Zero redundant research/build!)
        if (decision.action === ACQUISITION_DECISIONS.REUSE_EXISTING_SKILL) {
            logState(CAPABILITY_LIFECYCLE_STATES.ACTIVE, { action: 'REUSE_EXISTING_SKILL', skillId: decision.targetSkillId });
            const effectiveInputs = taskInputs || this.evaluator.getSyntheticTestInput(decision.targetSkillId);
            const execRes = this.executeAcquiredSkill(decision.targetSkillId, effectiveInputs, { tenantId, keepOutputDir });

            // If reused skill suddenly broke on new input format -> trigger controlled repair upgrade!
            if (!execRes.ok) {
                return this.acquireAndExecute({
                    userRequest,
                    taskInputs,
                    skillPlan,
                    toolErrors: [...toolErrors, execRes.error || 'Reused skill execution failed'],
                    tenantId,
                    permissions,
                    useLlm,
                    allowBlueprintFallback,
                    keepOutputDir,
                    signal
                });
            }

            return {
                handled: true,
                reusedExistingSkill: true,
                traceId,
                action: decision.action,
                skillId: decision.targetSkillId,
                version: execRes.version,
                status: CAPABILITY_LIFECYCLE_STATES.ACTIVE,
                executionResult: execRes,
                transitions,
                latencyMs: Date.now() - tStart
            };
        }

        // Case C: Fundamental/Infrastructure limitation or Approval/Dependency blocker
        if (decision.action === ACQUISITION_DECISIONS.EXPLAIN_UNAVAILABLE) {
            logState(CAPABILITY_LIFECYCLE_STATES.REJECTED, { reason: decision.rationale });
            return { handled: true, traceId, action: decision.action, status: CAPABILITY_LIFECYCLE_STATES.REJECTED, gap, decision, error: decision.rationale, transitions };
        }
        if (decision.action === ACQUISITION_DECISIONS.REQUEST_USER_APPROVAL) {
            logState(CAPABILITY_LIFECYCLE_STATES.BLOCKED, { reason: decision.rationale, missingDependencies: decision.missingDependencies });
            return { handled: true, traceId, action: decision.action, status: CAPABILITY_LIFECYCLE_STATES.BLOCKED, requiresApproval: true, gap, decision, error: decision.rationale, transitions };
        }

        // Circuit breaker check to prevent infinite acquisition loops
        const failCount = this._consecutiveFailures.get(gap.capabilityName) || 0;
        if (failCount >= this.circuitBreakerThreshold) {
            logState(CAPABILITY_LIFECYCLE_STATES.BLOCKED, { reason: 'Circuit breaker open due to repeated acquisition failures' });
            return { handled: true, traceId, status: CAPABILITY_LIFECYCLE_STATES.BLOCKED, gap, decision, error: 'Circuit breaker open for capability', transitions };
        }

        // 2. DETECTED -> RESEARCHING -> DESIGNING
        logState(CAPABILITY_LIFECYCLE_STATES.DETECTED, { capabilityName: gap.capabilityName, gapType: gap.gapType, action: decision.action });
        logState(CAPABILITY_LIFECYCLE_STATES.RESEARCHING, { capabilityName: gap.capabilityName });

        const priorMemory = this.retrieveCapabilityMemory({ capabilityName: gap.capabilityName, query: userRequest });
        const researchResult = await this.researcher.researchAndDesign({
            gap,
            decision,
            priorMemory,
            allowWebSearch: false
        });
        logState(CAPABILITY_LIFECYCLE_STATES.DESIGNING, {
            researchSource: researchResult.researchSource,
            language: researchResult.design.language,
            composedFrom: researchResult.design.composedFrom
        });

        // Prepare composed sub-skills if available (Cross-Domain Transfer!)
        const composedSkillPaths = {};
        const extraSandboxFiles = {};
        for (const subId of (researchResult.design.composedFrom || [])) {
            const sub = this.getAcquiredSkill(subId, { tenantId });
            if (sub && fs.existsSync(sub.executablePath)) {
                composedSkillPaths[subId] = sub.executablePath;
                const alias = subId === 'audio-narration' ? 'subskill_audio.py' : (subId === 'subtitle-generation' ? 'subskill_subtitles.py' : `subskill_${subId}.${sub.language === 'python' ? 'py' : 'js'}`);
                extraSandboxFiles[alias] = fs.readFileSync(sub.executablePath, 'utf8');
            }
        }

        // 3. BUILDING -> DRAFT -> TESTING -> VERIFIED (with bounded iterative repair loop!)
        logState(CAPABILITY_LIFECYCLE_STATES.BUILDING, { maxRepairIterations: this.maxRepairIterations });
        const existingCode = (gap.brokenSkill && fs.existsSync(gap.brokenSkill.executablePath))
            ? fs.readFileSync(gap.brokenSkill.executablePath, 'utf8')
            : null;
        const previousMetrics = gap.brokenSkill ? { score: gap.brokenSkill.lastVerificationScore } : null;

        let artifact = await this.builder.buildExecutableArtifact({
            gap,
            researchResult,
            composedSkillPaths,
            existingCode,
            failureDiagnostics: toolErrors.join(' | ') || null,
            useLlmCodeGen: useLlm,
            allowBlueprintFallback
        });
        artifact.files = { ...extraSandboxFiles, ...artifact.files };
        logState(CAPABILITY_LIFECYCLE_STATES.DRAFT, { generationSource: artifact.generationSource, entrypoint: artifact.entrypoint });

        let evalReport = null;
        let attemptsUsed = 0;
        let firstAttemptPassed = false;
        const evalInput = taskInputs || this.evaluator.getSyntheticTestInput(gap.capabilityName);

        for (let attempt = 1; attempt <= this.maxRepairIterations + 1; attempt++) {
            if (signal?.aborted) {
                logState(CAPABILITY_LIFECYCLE_STATES.FAILED, { reason: 'Cancelled by caller signal' });
                return { handled: true, traceId, status: CAPABILITY_LIFECYCLE_STATES.FAILED, error: 'Cancelled', transitions };
            }
            attemptsUsed = attempt;
            logState(CAPABILITY_LIFECYCLE_STATES.TESTING, { attempt, generationSource: artifact.generationSource });

            evalReport = await this.evaluator.evaluateArtifact({
                artifact,
                testInput: evalInput,
                previousMetrics: gap.needsModification ? null : previousMetrics,
                tenantId
            });

            if (evalReport.passed) {
                if (attempt === 1) firstAttemptPassed = true;
                break;
            }

            if (attempt <= this.maxRepairIterations) {
                const repaired = await this.builder.repairArtifact({
                    artifact,
                    failureDiagnostics: evalReport.failureReason,
                    gap,
                    researchResult,
                    composedSkillPaths,
                    allowBlueprintFallback
                });
                if (!repaired) break;
                repaired.files = { ...extraSandboxFiles, ...repaired.files };
                artifact = repaired;
            }
        }

        if (!evalReport || !evalReport.passed) {
            this._consecutiveFailures.set(gap.capabilityName, failCount + 1);
            const failState = evalReport?.status || CAPABILITY_LIFECYCLE_STATES.FAILED;
            logState(failState, { reason: evalReport?.failureReason || 'Verification failed' });
            this.recordCapabilityMemory({
                capabilityName: gap.capabilityName,
                domain: gap.domain,
                status: failState,
                generationSource: artifact.generationSource,
                attemptsUsed,
                lesson: `Acquisition failed after ${attemptsUsed} attempt(s): ${evalReport?.failureReason}`
            });
            return {
                handled: true,
                traceId,
                status: failState,
                gap,
                decision,
                researchResult,
                evalReport,
                attemptsUsed,
                transitions,
                error: evalReport?.failureReason || 'Verification failed',
                latencyMs: Date.now() - tStart
            };
        }

        // 4. VERIFIED -> PACKAGE -> REGISTER -> ACTIVE
        this._consecutiveFailures.set(gap.capabilityName, 0);
        logState(CAPABILITY_LIFECYCLE_STATES.VERIFIED, { score: evalReport.score, isolationMode: evalReport.isolationMode });

        const activatedSkill = this._packageAndActivateSkill({
            gap,
            researchResult,
            artifact,
            evalReport,
            tenantId
        });
        logState(CAPABILITY_LIFECYCLE_STATES.ACTIVE, { skillId: activatedSkill.id, version: activatedSkill.version, packageDir: activatedSkill.packageDir });

        // 5. EXECUTE THE NEWLY ACTIVATED SKILL ON THE USER'S ACTUAL REQUEST!
        const executionResult = this.executeAcquiredSkill(activatedSkill.id, evalInput, { tenantId, keepOutputDir });

        // 6. STORE LONG-TERM CAPABILITY MEMORY + HARNESS² LESSON FEEDBACK
        const totalLlmTokens = (researchResult.llmTokens || 0) + (artifact.llmTokensUsed || 0);
        this.recordCapabilityMemory({
            capabilityName: activatedSkill.id,
            domain: gap.domain,
            version: activatedSkill.version,
            status: CAPABILITY_LIFECYCLE_STATES.ACTIVE,
            researchSource: researchResult.researchSource,
            generationSource: artifact.generationSource,
            composedFrom: activatedSkill.composedFrom,
            verificationScore: evalReport.score,
            attemptsUsed,
            firstAttemptPassed,
            totalLlmTokens,
            latencyMs: Date.now() - tStart,
            lesson: `Acquired & verified executable [${activatedSkill.id}@${activatedSkill.version}] (${artifact.language}) via ${artifact.generationSource}; score=${evalReport.score}.`
        });

        if (this.recursiveOptimizer && typeof this.recursiveOptimizer.persistLesson === 'function') {
            try {
                this.recursiveOptimizer.persistLesson({
                    domain: gap.domain || 'capability_acquisition',
                    proposalSource: totalLlmTokens > 0 ? 'LLM' : 'HEURISTIC',
                    hypothesis: `Acquired executable capability ${activatedSkill.id}@${activatedSkill.version} (${artifact.language})`,
                    lesson: `Reuse verified executable skill [${activatedSkill.id}] instead of rebuilding.`,
                    adoptedVersion: activatedSkill.version,
                    confidence: 0.85
                });
            } catch (_) {}
        }

        return {
            handled: true,
            reusedExistingSkill: false,
            traceId,
            action: decision.action,
            skillId: activatedSkill.id,
            version: activatedSkill.version,
            packageDir: activatedSkill.packageDir,
            status: CAPABILITY_LIFECYCLE_STATES.ACTIVE,
            gap,
            decision,
            researchResult: {
                researchSource: researchResult.researchSource,
                llmModelUsed: researchResult.llmModelUsed,
                llmTokens: researchResult.llmTokens,
                verifiedFactsCount: researchResult.verifiedFacts.length,
                composedFrom: researchResult.design.composedFrom
            },
            generationSource: artifact.generationSource,
            attemptsUsed,
            firstAttemptPassed,
            evalReport,
            executionResult,
            totalLlmTokens,
            transitions,
            latencyMs: Date.now() - tStart
        };
    }
}

module.exports = {
    AutonomousCapabilityAcquisitionEngine,
    CAPABILITY_LIFECYCLE_STATES
};
