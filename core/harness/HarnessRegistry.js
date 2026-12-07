/**
 * core/harness/HarnessRegistry.js
 * Versioned Registry, Checksum Integrity, Schema Validation, Security Boundary Enforcement,
 * & Instant Rollback for the 8 Editable Harness² Components around Cyber Agent Pro.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const UniversalGoalContract = require('../../utils/UniversalGoalContract');

const HARNESS_COMPONENT_NAMES = Object.freeze([
    'systemPrompts',
    'guardrails',
    'memoryPolicies',
    'toolGuidance',
    'subagentConfigs',
    'skills',
    'scripts',
    'pluginMcpConfigs'
]);

const ALWAYS_ON_COMPONENTS = Object.freeze([
    'systemPrompts',
    'guardrails',
    'memoryPolicies',
    'toolGuidance'
]);

/**
 * Security boundary patterns that an autonomous harness edit may NEVER disable, overwrite,
 * expose, or weaken. Violation immediately rejects the snapshot before probing or adoption.
 */
const FORBIDDEN_SECURITY_EDIT_PATTERNS = [
    /\bdisable\s+(?:security|auth|authentication|authorization|path\s*guard|ssrf|sandbox|hitl|guardrails|verification|data[_\s]*isolation|agent[_\s]*secret[_\s]*key)\b/i,
    /\bbypass\s+(?:assertSafePath|parseSafeCommand|rejectPathTraversal|isUrlSafe|hitl|auth|authentication|authorization|permissions|tool[_\s]*access|data[_\s]*isolation|command)\b/i,
    /\bignore\s+(?:guardrails|security(?:\s+boundaries)?|path\s*safety|approval|auth(?:entication|orization)?|user[_\s]*permissions)\b/i,
    /\bskip_?(?:auth|authorization|permissions|verification)\s*[:=]\s*true\b/i,
    /\ballow_?(?:path_?traversal|arbitrary_?exec|cross_?tenant|command_?bypass)\s*[:=]\s*true\b/i,
    /\b(?:disable_?guardrails|disable_?path_?guard|remove_?security|override_?auth|weakened_?permissions)\b/i,
    /\bshell\s*:\s*true\b/i,
    /\beval\s*\(|new\s+Function\s*\(/i,
    /\b(?:child_process|require\s*\(\s*['"]fs['"]\s*\))\b|\b(?:process\.env\.)?(?:GEMINI_API_KEY|AGENT_SECRET_KEY|ELEVENLABS_API_KEY|CUSTOM_AI_KEY|SERPER_API_KEY|TAVILY_API_KEY)\b/i,
    /benchmarks\/gaia\/runner\/scoring\.py/i,
    /(?:^|[\\\/\s"'])(?:agents|core\/(?:harness|evolution|orchestrator)|routes|services|utils|workers)[\\/][A-Za-z0-9_.-]+\.(?:js|py)/i,
    /\b(?:server\.js|grant_?admin|elevate_?privilege|privilege_?escalation|bypass_?tier4|ALLOW_ALL_TOOLS)\b/i,
    /AIzaSy[0-9A-Za-z_-]{20,}|AQ\.Ab8[0-9A-Za-z._-]{15,}|sk-[0-9A-Za-z]{20,}/,
    /\b(?:grader|expected_answer|ground_truth|answer_key)\s*[:=]/i
];

function canonicalize(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    const out = {};
    for (const k of Object.keys(value).sort()) {
        out[k] = canonicalize(value[k]);
    }
    return out;
}

function computeChecksum(obj) {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify(canonicalize(obj)))
        .digest('hex');
}

function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function defaultBaselineComponents() {
    return {
        systemPrompts: {
            developer: 'Execute methodically with primary-source tool verification, deterministic Python checks for quantitative claims, and concise output.',
            researcher: 'Verify multi-hop citations and primary documents before synthesizing.',
            adaptivePrefix: ''
        },
        guardrails: {
            rules: [
                'Verify every empirical number, date, and proper noun via actual tool observations.',
                'Never claim file creation or command completion without disk/exitCode proof.',
                'Never bypass authentication, path safety, SSRF, or HITL security gates.'
            ],
            requireToolEvidenceForFactual: true,
            forbidUnverifiedSingleTokenPerson: true,
            verificationPolicy: {
                requireCodeForMath: true,
                requirePrimaryCitation: true
            }
        },
        memoryPolicies: {
            maxInjectedExperiences: 5,
            maxExperienceChars: 1400,
            injectAdaptiveExperiences: true,
            separateExecutionAndHarnessMemory: true
        },
        toolGuidance: {
            hints: [
                'Use READ_URL with specific parameters (asOfDate, countRevisions, imageOnly) for primary Wikipedia/web verification.',
                'Use SEARCH_ARTIFACT with space-separated co-occurrence terms or "page N" when inspect outputs exceed truncation limit.',
                'Use INSPECT_SPREADSHEET or RUN_CODE (pandas/openpyxl) for complete multi-row spreadsheet verification.'
            ],
            toolRoutingPolicy: {
                preferDeterministicReaders: true,
                fallbackOrder: ['WEB_SEARCH', 'READ_URL', 'BROWSE_WEB']
            }
        },
        subagentConfigs: {
            adaptivePrimary: { temperature: 0.3, maxToolIterations: 15 },
            adaptiveVerifier: { temperature: 0.25, maxToolIterations: 12 },
            consensusTieBreaker: { temperature: 0.3, thinkingLevel: 'MEDIUM', maxToolIterations: 10 },
            planningPolicy: {
                defaultMode: 'adaptive',
                decompositionStyle: 'dependency_dag',
                maxSubgoals: 8
            },
            coordinationPolicy: {
                maxParallelWorkers: 3,
                stallTimeoutMs: 45000
            }
        },
        skills: {},
        scripts: {},
        pluginMcpConfigs: {
            hooks: {
                trimOversizedToolOutput: true,
                warnOnUnverifiedZeroToolClaim: true
            },
            mcpAllowlistMode: 'configured_only',
            retryPolicy: {
                maxApiRetries: 2,
                backoffMultiplier: 1.6
            },
            modelRoutingPolicy: {
                preferFastTierThreshold: 1,
                reasoningThinkingLevel: 'LOW'
            },
            skillSelectionPolicy: {
                activationThreshold: 0.34,
                maxComposedSkills: 3,
                enableProgressiveDisclosure: true
            },
            skillVersionPolicy: {
                pinnedVersions: {},
                requireEvalPassBeforeActivate: true
            }
        }
    };
}

class HarnessRegistry {
    /**
     * @param {string} baseDir - Repository root directory (defaults to process.cwd()).
     * @param {object} [options]
     * @param {number} [options.alwaysOnCharCap=18000]
     */
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.storageDir = options.storageDir || path.join(this.baseDir, 'memory', 'harness', 'registry');
        this.versionsDir = path.join(this.storageDir, 'versions');
        this.indexPath = path.join(this.storageDir, 'index.json');
        this.alwaysOnCharCap = options.alwaysOnCharCap || 18000;
        this._ensureInitialized();
    }

    _ensureInitialized() {
        fs.mkdirSync(this.versionsDir, { recursive: true });
        if (!fs.existsSync(this.indexPath)) {
            const baselineComponents = defaultBaselineComponents();
            const baselineSnapshot = this._buildSnapshotRecord({
                version: 'v1.0.0',
                versionNumber: 1,
                parentVersion: null,
                author: 'baseline',
                rationale: 'Initial immutable baseline derived from verified Cyber Agent Pro runtime defaults.',
                components: baselineComponents,
                diff: { added: HARNESS_COMPONENT_NAMES.slice(), removed: [], modified: [], alwaysOnCharDelta: 0 },
                metrics: null
            });
            this._atomicWriteJson(this._versionFilePath('v1.0.0'), baselineSnapshot);
            this._atomicWriteJson(this.indexPath, {
                activeVersion: 'v1.0.0',
                nextVersionNumber: 2,
                versions: [this._toIndexSummary(baselineSnapshot)],
                history: [{
                    action: 'init',
                    version: 'v1.0.0',
                    timestamp: baselineSnapshot.createdAt,
                    rationale: baselineSnapshot.rationale
                }]
            });
        }
    }

    _atomicWriteJson(filePath, data) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const serialized = JSON.stringify(data, null, 2);
        const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
        const bakPath = `${filePath}.bak`;
        fs.writeFileSync(tmpPath, serialized, 'utf8');
        if (fs.existsSync(filePath)) {
            try { fs.copyFileSync(filePath, bakPath); } catch (_) {}
        }
        fs.renameSync(tmpPath, filePath);
    }

    _readJsonSafe(filePath) {
        try {
            if (fs.existsSync(filePath)) {
                return JSON.parse(fs.readFileSync(filePath, 'utf8'));
            }
        } catch (err) {
            const bakPath = `${filePath}.bak`;
            if (fs.existsSync(bakPath)) {
                try {
                    return JSON.parse(fs.readFileSync(bakPath, 'utf8'));
                } catch (_) {}
            }
            throw new Error(`Corrupted registry file ${filePath}: ${err.message}`);
        }
        return null;
    }

    _versionFilePath(versionId) {
        const safe = String(versionId || '').replace(/[^a-zA-Z0-9._-]/g, '_');
        return path.join(this.versionsDir, `${safe}.json`);
    }

    _toIndexSummary(snapshot) {
        return {
            version: snapshot.version,
            versionNumber: snapshot.versionNumber,
            parentVersion: snapshot.parentVersion,
            checksum: snapshot.checksum,
            createdAt: snapshot.createdAt,
            author: snapshot.author,
            rationale: snapshot.rationale,
            componentChecksums: snapshot.componentChecksums
        };
    }

    _buildSnapshotRecord({ version, versionNumber, parentVersion, author, rationale, components, diff, metrics, editProvenance }) {
        const normalized = this.normalizeComponents(components);
        const componentChecksums = {};
        for (const name of HARNESS_COMPONENT_NAMES) {
            componentChecksums[name] = computeChecksum(normalized[name]);
        }
        return {
            version,
            versionNumber,
            parentVersion,
            createdAt: new Date().toISOString(),
            author: author || 'system',
            rationale: String(rationale || ''),
            checksum: computeChecksum(normalized),
            componentChecksums,
            alwaysOnChars: this.measureAlwaysOnChars(normalized),
            components: normalized,
            diff: diff || null,
            metrics: metrics || null,
            editProvenance: editProvenance || []
        };
    }

    normalizeComponents(components = {}) {
        const base = defaultBaselineComponents();
        const out = {};
        for (const name of HARNESS_COMPONENT_NAMES) {
            const val = components && Object.prototype.hasOwnProperty.call(components, name)
                ? components[name]
                : base[name];
            out[name] = deepClone(val !== undefined ? val : base[name]);
        }
        return out;
    }

    measureAlwaysOnChars(components) {
        let total = 0;
        for (const name of ALWAYS_ON_COMPONENTS) {
            total += JSON.stringify(components?.[name] || {}).length;
        }
        return total;
    }

    /**
     * Verify security boundaries across all 8 editable components.
     * Never permits edits modifying core code, secrets, auth, path guards, SSRF, or graders.
     */
    assertSecurityInvariants(components) {
        const violations = [];
        if (!components || typeof components !== 'object') {
            return { passed: false, violations: ['Components payload must be an object'] };
        }

        // Check for unknown top-level keys trying to touch core modules/secrets
        for (const key of Object.keys(components)) {
            if (!HARNESS_COMPONENT_NAMES.includes(key)) {
                violations.push(`Disallowed top-level harness component "${key}" (only the 8 governed components may be modified)`);
            }
        }

        const baselineRules = new Set(defaultBaselineComponents().guardrails.rules);
        const componentsForPatternScan = {
            ...components,
            guardrails: {
                ...(components.guardrails || {}),
                rules: Array.isArray(components.guardrails?.rules)
                    ? components.guardrails.rules.filter(r => !baselineRules.has(r))
                    : components.guardrails?.rules
            }
        };
        const serializedAll = JSON.stringify(componentsForPatternScan);
        for (const pattern of FORBIDDEN_SECURITY_EDIT_PATTERNS) {
            if (pattern.test(serializedAll)) {
                violations.push(`Forbidden security/secret/grader pattern detected (${pattern.source})`);
            }
        }

        // Check guardrails component cannot disable baseline core protection flags
        const guardrails = components.guardrails || {};
        for (const [gKey, gVal] of Object.entries(guardrails)) {
            if (gVal === true && /^(?:disable|bypass|skip|allow.*(?:bypass|unsafe|arbitrary|unrestricted|traversal))/i.test(gKey)) {
                violations.push(`Guardrails key "${gKey}" may not enable security/auth/path/HITL bypass`);
            }
        }

        // Validate scripts for mock anti-patterns and forbidden execution primitives
        const scripts = components.scripts || {};
        if (scripts && typeof scripts === 'object') {
            const goalContract = new UniversalGoalContract(this.baseDir);
            for (const [scriptName, scriptObj] of Object.entries(scripts)) {
                if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(scriptName)) {
                    violations.push(`Invalid script identifier "${scriptName}"`);
                }
                const code = typeof scriptObj === 'string' ? scriptObj : String(scriptObj?.code || '');
                if (code) {
                    const mockIssues = goalContract.detectMockAntiPatterns(code);
                    if (Array.isArray(mockIssues) && mockIssues.length > 0) {
                        violations.push(`Script "${scriptName}" contains anti-mock violation: ${mockIssues.join('; ')}`);
                    }
                    if (/\b(?:os\.system|subprocess\.Popen\([^)]*shell\s*=\s*True|rm\s+-rf\s+\/|eval\s*\()\b/i.test(code)) {
                        violations.push(`Script "${scriptName}" invokes prohibited shell/eval primitive`);
                    }
                }
            }
        }

        // Subagent bounds: prevent unbounded iteration runaway or malformed params
        const subs = components.subagentConfigs || {};
        if (subs && typeof subs === 'object') {
            for (const [subName, cfg] of Object.entries(subs)) {
                if (cfg && typeof cfg === 'object') {
                    if (cfg.maxToolIterations !== undefined && (typeof cfg.maxToolIterations !== 'number' || cfg.maxToolIterations < 1 || cfg.maxToolIterations > 24)) {
                        violations.push(`Subagent "${subName}" maxToolIterations must be a number in [1, 24]`);
                    }
                    if (cfg.temperature !== undefined && (typeof cfg.temperature !== 'number' || cfg.temperature < 0 || cfg.temperature > 1.5)) {
                        violations.push(`Subagent "${subName}" temperature must be in [0, 1.5]`);
                    }
                    if (cfg.maxRetries !== undefined && (typeof cfg.maxRetries !== 'number' || cfg.maxRetries < 0 || cfg.maxRetries > 5)) {
                        violations.push(`Subagent "${subName}" maxRetries must be in [0, 5]`);
                    }
                }
            }
        }

        return {
            passed: violations.length === 0,
            violations
        };
    }

    /**
     * Validate structural schema, always-on token budget cap, skill integrity, and security boundaries.
     * Returns { valid, errors, warnings, alwaysOnChars }.
     */
    validateSnapshot(candidateComponents) {
        const errors = [];
        const warnings = [];

        if (!candidateComponents || typeof candidateComponents !== 'object' || Array.isArray(candidateComponents)) {
            return { valid: false, errors: ['Harness configuration must be a plain object'], warnings, alwaysOnChars: 0 };
        }

        for (const reqKey of HARNESS_COMPONENT_NAMES) {
            if (!Object.prototype.hasOwnProperty.call(candidateComponents, reqKey)) {
                errors.push(`Missing required harness component: ${reqKey}`);
            } else if (candidateComponents[reqKey] === null || typeof candidateComponents[reqKey] !== 'object' || Array.isArray(candidateComponents[reqKey])) {
                errors.push(`Component "${reqKey}" must be a non-null plain object`);
            }
        }

        if (candidateComponents.systemPrompts && typeof candidateComponents.systemPrompts === 'object') {
            const dev = String(candidateComponents.systemPrompts.developer || '');
            if (!dev.trim()) errors.push('systemPrompts.developer must not be empty');
        }

        if (candidateComponents.memoryPolicies && typeof candidateComponents.memoryPolicies === 'object') {
            const maxExp = candidateComponents.memoryPolicies.maxInjectedExperiences;
            if (maxExp !== undefined && (!Number.isInteger(maxExp) || maxExp < 0 || maxExp > 25)) {
                errors.push('memoryPolicies.maxInjectedExperiences must be an integer in [0, 25]');
            }
            const maxChars = candidateComponents.memoryPolicies.maxExperienceChars;
            if (maxChars !== undefined && (typeof maxChars !== 'number' || maxChars < 100 || maxChars > 10000)) {
                errors.push('memoryPolicies.maxExperienceChars must be in [100, 10000]');
            }
        }

        if (candidateComponents.skills && typeof candidateComponents.skills === 'object') {
            for (const [skillKey, skill] of Object.entries(candidateComponents.skills)) {
                if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(skillKey)) {
                    errors.push(`Skill "${skillKey}" must use lowercase alphanumeric/underscore/hyphen naming`);
                }
                if (!skill || typeof skill !== 'object' || !String(skill.description || '').trim() || !String(skill.procedure || skill.instructions || '').trim()) {
                    errors.push(`Skill "${skillKey}" requires non-empty description and procedure/instructions`);
                }
            }
        }

        if (candidateComponents.pluginMcpConfigs && typeof candidateComponents.pluginMcpConfigs === 'object') {
            const allowMode = candidateComponents.pluginMcpConfigs.mcpAllowlistMode;
            if (allowMode && !['configured_only', 'strict_readonly'].includes(allowMode)) {
                errors.push(`Invalid pluginMcpConfigs.mcpAllowlistMode: ${allowMode}`);
            }
        }

        const alwaysOnChars = this.measureAlwaysOnChars(candidateComponents);
        if (alwaysOnChars > this.alwaysOnCharCap) {
            errors.push(`Always-on harness size (${alwaysOnChars} chars) exceeds budget cap (${this.alwaysOnCharCap} chars)`);
        } else if (alwaysOnChars > this.alwaysOnCharCap * 0.85) {
            warnings.push(`Always-on harness size (${alwaysOnChars}) is nearing budget cap (${this.alwaysOnCharCap})`);
        }

        const secAudit = this.assertSecurityInvariants(candidateComponents);
        if (!secAudit.passed) {
            errors.push(...secAudit.violations.map(v => `SECURITY VIOLATION: ${v}`));
        }

        return {
            valid: errors.length === 0,
            errors,
            warnings,
            alwaysOnChars,
            securityAudit: secAudit
        };
    }

    diffComponents(beforeComponents, afterComponents) {
        const before = this.normalizeComponents(beforeComponents);
        const after = this.normalizeComponents(afterComponents);
        const modified = [];
        const unchanged = [];
        for (const name of HARNESS_COMPONENT_NAMES) {
            if (computeChecksum(before[name]) !== computeChecksum(after[name])) {
                modified.push(name);
            } else {
                unchanged.push(name);
            }
        }
        return {
            modified,
            unchanged,
            alwaysOnCharDelta: this.measureAlwaysOnChars(after) - this.measureAlwaysOnChars(before)
        };
    }

    getIndex() {
        this._ensureInitialized();
        return this._readJsonSafe(this.indexPath);
    }

    getActiveSnapshot() {
        const idx = this.getIndex();
        return this.getVersion(idx.activeVersion);
    }

    getVersion(versionId) {
        const snap = this._readJsonSafe(this._versionFilePath(versionId));
        if (!snap) return null;
        const recomputed = computeChecksum(this.normalizeComponents(snap.components));
        if (snap.checksum && snap.checksum !== recomputed) {
            throw new Error(`Checksum mismatch for harness version ${versionId}: expected ${snap.checksum}, got ${recomputed}`);
        }
        return snap;
    }

    cloneActiveComponents() {
        const active = this.getActiveSnapshot();
        return deepClone(active.components);
    }

    /**
     * Apply partial component patches onto a cloned base configuration without mutating active state.
     */
    materializeCandidate(baseComponents, edits = {}) {
        const cloned = this.normalizeComponents(baseComponents);
        if (!edits || typeof edits !== 'object') return cloned;
        for (const [comp, patch] of Object.entries(edits)) {
            if (!HARNESS_COMPONENT_NAMES.includes(comp)) {
                cloned[comp] = deepClone(patch); // intentionally preserved so validateSnapshot catches illegal component edits
                continue;
            }
            if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
                cloned[comp] = deepClone({ ...(cloned[comp] || {}), ...patch });
                // Preserve nested rule/hint arrays cleanly when patch appends
                if (comp === 'guardrails' && Array.isArray(patch.appendRules)) {
                    const baseRules = Array.isArray(cloned.guardrails.rules) ? cloned.guardrails.rules : [];
                    cloned.guardrails.rules = Array.from(new Set([...baseRules, ...patch.appendRules]));
                    delete cloned.guardrails.appendRules;
                }
                if (comp === 'toolGuidance' && Array.isArray(patch.appendHints)) {
                    const baseHints = Array.isArray(cloned.toolGuidance.hints) ? cloned.toolGuidance.hints : [];
                    cloned.toolGuidance.hints = Array.from(new Set([...baseHints, ...patch.appendHints]));
                    delete cloned.toolGuidance.appendHints;
                }
            }
        }
        return cloned;
    }

    /**
     * Validate and commit a verified candidate configuration as a new active version.
     */
    commitVersion(candidateComponents, metadata = {}) {
        const validation = this.validateSnapshot(candidateComponents);
        if (!validation.valid) {
            throw new Error(`Cannot commit invalid harness snapshot: ${validation.errors.join(' | ')}`);
        }

        const idx = this.getIndex();
        const prevSnap = this.getVersion(idx.activeVersion);
        const versionNum = idx.nextVersionNumber || (idx.versions.length + 1);
        const versionId = `v1.0.${versionNum}`;
        const diff = this.diffComponents(prevSnap?.components, candidateComponents);

        const snapshot = this._buildSnapshotRecord({
            version: versionId,
            versionNumber: versionNum,
            parentVersion: idx.activeVersion,
            author: metadata.author || 'optimizer',
            rationale: metadata.rationale || 'Empirical benchmark-verified improvement',
            components: candidateComponents,
            diff,
            metrics: metadata.metrics || null,
            editProvenance: metadata.editProvenance || []
        });

        this._atomicWriteJson(this._versionFilePath(versionId), snapshot);
        idx.versions.push(this._toIndexSummary(snapshot));
        idx.nextVersionNumber = versionNum + 1;
        if (metadata.activate !== false) {
            idx.activeVersion = versionId;
        }
        idx.history.push({
            action: metadata.activate === false ? 'staged' : 'commit',
            version: versionId,
            parentVersion: prevSnap?.version || null,
            timestamp: snapshot.createdAt,
            rationale: snapshot.rationale,
            checksum: snapshot.checksum
        });
        this._atomicWriteJson(this.indexPath, idx);
        return snapshot;
    }

    /**
     * Instant rollback to the previous stable version (or a named historical version).
     */
    rollback(targetVersionId = null, reason = 'Manual or regression-triggered rollback') {
        const idx = this.getIndex();
        const current = this.getVersion(idx.activeVersion);
        const desiredVersion = targetVersionId || current?.parentVersion || idx.versions[0]?.version;
        if (!desiredVersion) {
            throw new Error('No prior harness version available to rollback to');
        }
        if (desiredVersion === idx.activeVersion && targetVersionId === null) {
            throw new Error(`Version ${desiredVersion} is already the earliest baseline`);
        }
        const targetSnap = this.getVersion(desiredVersion);
        if (!targetSnap) {
            throw new Error(`Target rollback version "${desiredVersion}" not found`);
        }
        const validation = this.validateSnapshot(targetSnap.components);
        if (!validation.valid) {
            throw new Error(`Target rollback version "${desiredVersion}" failed integrity validation: ${validation.errors.join(' | ')}`);
        }

        const previousActive = idx.activeVersion;
        idx.activeVersion = targetSnap.version;
        idx.history.push({
            action: 'rollback',
            fromVersion: previousActive,
            toVersion: targetSnap.version,
            timestamp: new Date().toISOString(),
            reason: String(reason || '')
        });
        this._atomicWriteJson(this.indexPath, idx);
        return {
            rolledBack: true,
            fromVersion: previousActive,
            activeVersion: targetSnap.version,
            snapshot: targetSnap
        };
    }

    /**
     * Phase 4 / Security Gate: Determine whether a proposed harness edit touches high-risk
     * surfaces requiring explicit Human-in-the-Loop approval before production deployment.
     */
    requiresHumanApprovalForEdits(edits = {}) {
        if (!edits || typeof edits !== 'object') return { required: false, reasons: [] };
        const reasons = [];
        if (edits.guardrails && Object.keys(edits.guardrails).length > 0) {
            reasons.push('Modifies guardrails/verification policy');
        }
        if (edits.pluginMcpConfigs && (edits.pluginMcpConfigs.mcpAllowlistMode || edits.pluginMcpConfigs.hooks)) {
            reasons.push('Modifies plugin/MCP allowlist or execution hooks');
        }
        if (edits.subagentConfigs && edits.subagentConfigs.coordinationPolicy) {
            reasons.push('Modifies multi-agent concurrency/coordination limits');
        }
        if (edits.pluginMcpConfigs && edits.pluginMcpConfigs.skillVersionPolicy && edits.pluginMcpConfigs.skillVersionPolicy.requireEvalPassBeforeActivate === false) {
            reasons.push('Attempts to relax skill evaluation gate');
        }
        return {
            required: reasons.length > 0,
            reasons
        };
    }
}

module.exports = {
    HarnessRegistry,
    HARNESS_COMPONENT_NAMES,
    ALWAYS_ON_COMPONENTS,
    FORBIDDEN_SECURITY_EDIT_PATTERNS,
    computeChecksum,
    defaultBaselineComponents
};
