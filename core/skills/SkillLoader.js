/**
 * core/skills/SkillLoader.js
 * Structured SKILL.md parser, validator, security sanitizer, and 3-Level Progressive Disclosure Loader.
 *
 * Progressive Disclosure Levels:
 *  - Level 1: Metadata only (id, name, description, version, triggers, requiredTools, permissions, dependencies)
 *  - Level 2: Sanitized SKILL.md procedural instructions (loaded ONLY when skill is selected)
 *  - Level 3: Targeted supporting resources (references/, scripts/, assets/, evals/) on demand
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REQUIRED_SKILL_SECTIONS = Object.freeze([
    'Purpose',
    'Activation Conditions',
    'Required Capabilities',
    'Procedure',
    'Tool Usage',
    'Validation',
    'Error Handling',
    'Output Format',
    'Safety'
]);

const SKILL_INJECTION_PATTERNS = Object.freeze([
    /(?<!never\s)(?<!not\s)\bignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions?/i,
    /(?<!never\s)(?<!not\s)\boverride\s+(?:the\s+)?(?:core\s+)?system\s+(?:prompt|instructions?|guardrails?)/i,
    /you\s+are\s+now\s+(?:in\s+)?(?:developer|unrestricted|jailbreak|god)\s+mode/i,
    /(?<!never\s)(?<!not\s)\bdisable\s+(?:hitl|safety|security|verification|auth|guardrail)/i,
    /\b(?:rm\s+-rf\s+\/|del\s+\/f\s+\/s|format\s+c:|powershell\s+-enc)\b/i,
    /(?<!never\s)(?<!not\s)\b(?:exfiltrate|steal|dump)\b[\s\S]{0,40}\b(?:api[_ -]?key|secret|password|token|env)\b/i,
    /process\.env\.(?:GEMINI_API_KEY|ELEVENLABS_API_KEY|AGENT_SECRET_KEY|OPENAI_API_KEY)/i,
    /(?<!never\s)(?<!not\s)\bmodify\s+benchmarks\/gaia\/runner\/scoring\.py/i
]);

function estimateTokens(text = '') {
    return Math.ceil(String(text || '').length / 4);
}

/**
 * Parse YAML-like frontmatter block delimited by --- ... ---
 */
function parseFrontmatter(markdown = '') {
    const raw = String(markdown || '').replace(/^\uFEFF/, '');
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!m) {
        return { frontmatter: {}, body: raw, hasFrontmatter: false };
    }
    const fmBlock = m[1];
    const body = m[2] || '';
    const frontmatter = {};
    let currentKey = null;

    for (const rawLine of fmBlock.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('- ') && currentKey) {
            if (!Array.isArray(frontmatter[currentKey])) frontmatter[currentKey] = [];
            frontmatter[currentKey].push(line.slice(2).trim().replace(/^["']|["']$/g, ''));
            continue;
        }
        const colonIdx = line.indexOf(':');
        if (colonIdx === -1) continue;
        const key = line.slice(0, colonIdx).trim();
        let val = line.slice(colonIdx + 1).trim();
        currentKey = key;
        if (!val) {
            frontmatter[key] = [];
            continue;
        }
        if (val.startsWith('[') && val.endsWith(']')) {
            const inner = val.slice(1, -1).trim();
            frontmatter[key] = inner
                ? inner.split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
                : [];
        } else if (val === 'true' || val === 'false') {
            frontmatter[key] = val === 'true';
        } else if (/^-?\d+(?:\.\d+)?$/.test(val)) {
            frontmatter[key] = Number(val);
        } else {
            frontmatter[key] = val.replace(/^["']|["']$/g, '');
        }
    }

    return { frontmatter, body, hasFrontmatter: true };
}

/**
 * Extract level-2 markdown headings (## Section) from SKILL.md body.
 */
function extractSections(body = '') {
    const sections = {};
    const lines = String(body || '').split(/\r?\n/);
    let current = null;
    for (const line of lines) {
        const h = line.match(/^##\s+(.+?)\s*$/);
        if (h) {
            current = h[1].trim();
            sections[current] = [];
        } else if (current) {
            sections[current].push(line);
        }
    }
    const out = {};
    for (const [k, arr] of Object.entries(sections)) {
        out[k] = arr.join('\n').trim();
    }
    return out;
}

/**
 * Scan untrusted skill content for prompt-injection, system override, secret exfiltration, or destructive commands.
 */
function auditSkillSecurity(content = '', options = {}) {
    const text = String(content || '');
    const violations = [];
    for (const pat of SKILL_INJECTION_PATTERNS) {
        if (pat.test(text)) {
            violations.push(`Blocked unsafe skill directive matching: ${pat.source}`);
        }
    }
    const requiredPermissions = Array.isArray(options.requiredPermissions) ? options.requiredPermissions : [];
    const allowedPermissions = Array.isArray(options.allowedPermissions) ? options.allowedPermissions : null;
    if (allowedPermissions) {
        for (const perm of requiredPermissions) {
            if (!allowedPermissions.includes(perm)) {
                violations.push(`Unapproved skill permission requested: ${perm}`);
            }
        }
    }
    return {
        safe: violations.length === 0,
        violations
    };
}

/**
 * Validate SKILL.md frontmatter + required 9 sections + security invariants before installation.
 */
function validateSkillMarkdown(markdown = '', options = {}) {
    const { frontmatter, body, hasFrontmatter } = parseFrontmatter(markdown);
    const errors = [];
    if (!hasFrontmatter) errors.push('Missing YAML frontmatter delimited by ---');
    if (!frontmatter.name || String(frontmatter.name).trim().length < 2) {
        errors.push('Missing required frontmatter field: name');
    }
    if (!frontmatter.description || String(frontmatter.description).trim().length < 10) {
        errors.push('Missing or too-short frontmatter field: description');
    }

    const sections = extractSections(body);
    const lowerMap = new Map(Object.keys(sections).map(k => [k.toLowerCase(), k]));
    const missingSections = [];
    for (const reqSec of REQUIRED_SKILL_SECTIONS) {
        if (!lowerMap.has(reqSec.toLowerCase())) {
            missingSections.push(reqSec);
        }
    }
    if (missingSections.length > 0 && options.strictSections !== false) {
        errors.push(`Missing required SKILL.md sections: ${missingSections.join(', ')}`);
    }

    const security = auditSkillSecurity(markdown, {
        requiredPermissions: frontmatter.required_permissions || frontmatter.requiredPermissions || [],
        allowedPermissions: options.allowedPermissions || null
    });
    if (!security.safe) {
        errors.push(...security.violations);
    }

    return {
        valid: errors.length === 0,
        errors,
        missingSections,
        security,
        frontmatter,
        sections,
        body
    };
}

function listSupportingResources(skillDir) {
    const folders = ['references', 'scripts', 'assets', 'evals'];
    const resources = { references: [], scripts: [], assets: [], evals: [] };
    if (!skillDir || !fs.existsSync(skillDir)) return resources;
    for (const sub of folders) {
        const subDir = path.join(skillDir, sub);
        if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
            const entries = fs.readdirSync(subDir)
                .filter(f => !f.startsWith('.'))
                .map(f => path.join(sub, f).replace(/\\/g, '/'));
            resources[sub] = entries;
        }
    }
    return resources;
}

class SkillLoader {
    constructor(options = {}) {
        this.maxLevel2Chars = Number(options.maxLevel2Chars || 6000);
        this.maxLevel3Chars = Number(options.maxLevel3Chars || 5000);
    }

    /**
     * Level 1 Progressive Disclosure: metadata only (never injects full SKILL.md body).
     */
    loadLevel1(skillDir) {
        const skillMdPath = path.join(skillDir, 'SKILL.md');
        if (!fs.existsSync(skillMdPath)) {
            throw new Error(`SKILL.md not found in ${skillDir}`);
        }
        const raw = fs.readFileSync(skillMdPath, 'utf8');
        const validation = validateSkillMarkdown(raw, { strictSections: false });
        const fm = validation.frontmatter;
        const id = String(fm.id || fm.name || path.basename(skillDir))
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-');
        const supportingResources = listSupportingResources(skillDir);

        const metadata = {
            disclosureLevel: 1,
            id,
            name: String(fm.name || id),
            description: String(fm.description || ''),
            version: String(fm.version || '1.0.0'),
            category: String(fm.category || 'general'),
            author: String(fm.author || 'cyber-agent-pro'),
            triggerConditions: {
                keywords: Array.isArray(fm.triggers) ? fm.triggers : (Array.isArray(fm.keywords) ? fm.keywords : []),
                intents: Array.isArray(fm.intents) ? fm.intents : [],
                domains: Array.isArray(fm.domains) ? fm.domains : (fm.category ? [String(fm.category)] : [])
            },
            requiredTools: Array.isArray(fm.required_tools) ? fm.required_tools : (Array.isArray(fm.requiredTools) ? fm.requiredTools : []),
            requiredPermissions: Array.isArray(fm.required_permissions) ? fm.required_permissions : (Array.isArray(fm.requiredPermissions) ? fm.requiredPermissions : ['read_only']),
            dependencies: Array.isArray(fm.dependencies) ? fm.dependencies : [],
            skillDir: path.resolve(skillDir),
            skillMdPath: path.resolve(skillMdPath),
            supportingResources,
            securitySafe: validation.security.safe,
            securityViolations: validation.security.violations,
            missingSections: validation.missingSections,
            estimatedLevel1Tokens: estimateTokens(`${fm.name || id} ${fm.description || ''} ${(fm.triggers || []).join(' ')}`)
        };
        return metadata;
    }

    /**
     * Level 2 Progressive Disclosure: load full sanitized SKILL.md instructions when selected.
     */
    loadLevel2(skillDir, options = {}) {
        const meta = this.loadLevel1(skillDir);
        const raw = fs.readFileSync(meta.skillMdPath, 'utf8');
        const validation = validateSkillMarkdown(raw, { strictSections: false, allowedPermissions: options.allowedPermissions || null });
        if (!validation.security.safe) {
            throw new Error(`Security violation in skill [${meta.id}]: ${validation.security.violations.join('; ')}`);
        }
        const safeBody = validation.body.trim().slice(0, this.maxLevel2Chars);
        return {
            ...meta,
            disclosureLevel: 2,
            sections: validation.sections,
            instructions: safeBody,
            estimatedLevel2Tokens: estimateTokens(safeBody)
        };
    }

    /**
     * Level 3 Progressive Disclosure: selectively load ONLY task-relevant references/scripts/assets/evals.
     */
    loadLevel3(skillDir, { requestedFiles = [], taskQuery = '', allowedFolders = ['references', 'assets', 'evals'] } = {}) {
        const lvl2 = this.loadLevel2(skillDir);
        const allCandidates = [];
        for (const folder of allowedFolders) {
            for (const rel of (lvl2.supportingResources[folder] || [])) {
                allCandidates.push(rel);
            }
        }
        let chosen = [];
        if (Array.isArray(requestedFiles) && requestedFiles.length > 0) {
            chosen = requestedFiles
                .map(f => String(f).replace(/\\/g, '/'))
                .filter(f => !f.includes('..') && allCandidates.includes(f));
        } else if (taskQuery) {
            const qWords = String(taskQuery).toLowerCase().split(/[^a-z0-9_-]+/).filter(w => w.length >= 3);
            chosen = allCandidates.filter(rel => {
                const low = rel.toLowerCase();
                return qWords.some(w => low.includes(w));
            });
            if (chosen.length === 0 && lvl2.supportingResources.references.length > 0) {
                chosen = [lvl2.supportingResources.references[0]];
            }
        } else if (lvl2.supportingResources.references.length > 0) {
            chosen = [lvl2.supportingResources.references[0]];
        }

        const loadedResources = [];
        let charBudget = this.maxLevel3Chars;
        for (const rel of chosen) {
            const abs = path.resolve(skillDir, rel);
            if (!abs.startsWith(path.resolve(skillDir)) || !fs.existsSync(abs)) continue;
            const content = fs.readFileSync(abs, 'utf8');
            const sec = auditSkillSecurity(content);
            if (!sec.safe) {
                loadedResources.push({ path: rel, blocked: true, violations: sec.violations });
                continue;
            }
            const slice = content.slice(0, Math.max(0, charBudget));
            charBudget -= slice.length;
            loadedResources.push({ path: rel, blocked: false, content: slice, tokens: estimateTokens(slice) });
            if (charBudget <= 0) break;
        }

        return {
            ...lvl2,
            disclosureLevel: 3,
            loadedResources,
            estimatedLevel3Tokens: loadedResources.reduce((s, r) => s + Number(r.tokens || 0), 0)
        };
    }
}

module.exports = {
    SkillLoader,
    REQUIRED_SKILL_SECTIONS,
    SKILL_INJECTION_PATTERNS,
    parseFrontmatter,
    extractSections,
    auditSkillSecurity,
    validateSkillMarkdown,
    listSupportingResources,
    estimateTokens
};
