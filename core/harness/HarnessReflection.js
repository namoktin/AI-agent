/**
 * core/harness/HarnessReflection.js
 * Harnessing-Level Recursion Engine (strictly separated from task execution experiences in
 * memory/experiences.json & memory/EXPERIENCES.md). Stores domain-indexed adopted harness snapshots,
 * transferable improvement lessons, empirical evidence, and anti-leak guards.
 */

const fs = require('fs');
const path = require('path');
const { computeChecksum } = require('./HarnessRegistry');

const GRADER_LEAK_RE = /\b(?:grader|ground_truth|expected_answer|rubric|answer_key)\b/i;

function sanitizeDomainSlug(domain) {
    return String(domain || 'general')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'general';
}

function assertNoAnswerOrGraderLeak(payload) {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
    if (GRADER_LEAK_RE.test(raw)) {
        throw new Error('Harness reflection rejected: contains prohibited grader/answer-key leakage markers');
    }
}

class HarnessReflection {
    /**
     * @param {string} baseDir
     * @param {object} [options]
     * @param {object} [options.skillLibrary] - Optional SkillLibrary instance to promote proven strategies without polluting experiences.json.
     */
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.rootDir = options.rootDir || path.join(this.baseDir, 'memory', 'harness');
        this.libraryDir = path.join(this.rootDir, 'library');
        this.reflectionsLogPath = path.join(this.rootDir, 'reflections.json');
        this.skillLibrary = options.skillLibrary || null;
        fs.mkdirSync(this.libraryDir, { recursive: true });
    }

    _atomicWrite(filePath, content) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, content, 'utf8');
        fs.renameSync(tmp, filePath);
    }

    _readJsonList(filePath) {
        if (!fs.existsSync(filePath)) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            return Array.isArray(parsed) ? parsed : [];
        } catch (err) {
            return [];
        }
    }

    /**
     * Distill evidence-supported transferable lesson from a completed Propose-Probe-Compose-Adopt round.
     */
    recordOptimizationOutcome(outcome = {}) {
        const domain = sanitizeDomainSlug(outcome.domain || 'general');
        const lesson = {
            id: `href_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            timestamp: new Date().toISOString(),
            domain,
            adopted: Boolean(outcome.adopted),
            adoptedVersion: outcome.adoptedVersion || null,
            baselineVersion: outcome.baselineVersion || null,
            cue: String(outcome.cue || outcome.triggerReason || `When handling ${domain} tasks`).trim(),
            lesson: String(outcome.lesson || outcome.summary || '').trim(),
            evidence: String(outcome.evidence || '').trim(),
            confidence: outcome.confidence || (outcome.adopted ? 'high' : 'low'),
            componentTargets: Array.isArray(outcome.componentTargets) ? outcome.componentTargets : [],
            metricsDelta: outcome.metricsDelta || {},
            rejectedReasons: outcome.rejectedReasons || []
        };

        if (!lesson.lesson || !lesson.evidence) {
            throw new Error('HarnessReflection requires non-empty lesson and empirical evidence');
        }
        assertNoAnswerOrGraderLeak(lesson);

        // 1. Append to central harness reflection ledger (separate from memory/experiences.json!)
        const logEntries = this._readJsonList(this.reflectionsLogPath);
        logEntries.push(lesson);
        this._atomicWrite(this.reflectionsLogPath, JSON.stringify(logEntries.slice(-500), null, 2));

        // 2. If adopted, persist per-domain Harness² library entry + rebuild domain INDEX.md
        if (lesson.adopted && outcome.adoptedSnapshot) {
            assertNoAnswerOrGraderLeak(outcome.adoptedSnapshot.components);
            const domainPath = path.join(this.libraryDir, domain);
            const entryId = `${lesson.adoptedVersion || 'vnext'}_${Date.now()}`;
            const entryDir = path.join(domainPath, 'harnesses', entryId);
            fs.mkdirSync(entryDir, { recursive: true });

            this._atomicWrite(
                path.join(entryDir, 'harness.json'),
                JSON.stringify({
                    version: outcome.adoptedSnapshot.version,
                    checksum: outcome.adoptedSnapshot.checksum || computeChecksum(outcome.adoptedSnapshot.components),
                    components: outcome.adoptedSnapshot.components
                }, null, 2)
            );

            const md = [
                `# Harness Reflection — ${domain} (${entryId})`,
                '',
                `- **adopted**: \`${lesson.adoptedVersion}\``,
                `- **cue**: ${lesson.cue}`,
                `- **lesson**: ${lesson.lesson}`,
                `- **evidence**: ${lesson.evidence}`,
                `- **confidence**: ${lesson.confidence}`,
                `- **components**: ${lesson.componentTargets.join(', ') || 'none'}`,
                `- **delta**: ${JSON.stringify(lesson.metricsDelta)}`,
                ''
            ].join('\n');
            this._atomicWrite(path.join(entryDir, 'EXPERIENCE.md'), md);
            this._rebuildDomainIndex(domain);

            // Optional bridge into SkillLibrary procedural strategies when empirical gain > 0
            if (this.skillLibrary && typeof this.skillLibrary.saveOptimalStrategy === 'function' && (lesson.metricsDelta?.weightedDelta || 0) > 0) {
                try {
                    this.skillLibrary.saveOptimalStrategy(`harness_${domain}`, {
                        domain,
                        cue: lesson.cue,
                        adoptedVersion: lesson.adoptedVersion,
                        componentTargets: lesson.componentTargets,
                        weightedDelta: lesson.metricsDelta.weightedDelta,
                        verified: true
                    });
                } catch (_) {}
            }
        }

        return lesson;
    }

    _rebuildDomainIndex(domain) {
        const domainSlug = sanitizeDomainSlug(domain);
        const domainPath = path.join(this.libraryDir, domainSlug);
        const harnessesDir = path.join(domainPath, 'harnesses');
        const rows = [
            `# Harness² Experience Library — ${domainSlug}`,
            '',
            'Adopted configurations and empirical lessons for this domain (strictly separated from execution experience memory).',
            ''
        ];
        if (fs.existsSync(harnessesDir)) {
            const entries = fs.readdirSync(harnessesDir).sort();
            for (const name of entries) {
                const expFile = path.join(harnessesDir, name, 'EXPERIENCE.md');
                if (!fs.existsSync(expFile)) continue;
                const txt = fs.readFileSync(expFile, 'utf8');
                const cueLine = (txt.match(/^- \*\*cue\*\*: (.+)$/m) || [])[1] || '';
                const lessonLine = (txt.match(/^- \*\*lesson\*\*: (.+)$/m) || [])[1] || '';
                rows.push(`## \`harnesses/${name}/\``);
                if (cueLine) rows.push(`- **cue**: ${cueLine}`);
                if (lessonLine) rows.push(`- **lesson**: ${lessonLine}`);
                rows.push('');
            }
        }
        this._atomicWrite(path.join(domainPath, 'INDEX.md'), rows.join('\n'));
    }

    getDomainLessons(domain = null, { limit = 10, adoptedOnly = false } = {}) {
        const all = this._readJsonList(this.reflectionsLogPath);
        const slug = domain ? sanitizeDomainSlug(domain) : null;
        return all
            .filter(item => (!slug || item.domain === slug || item.domain === 'general') && (!adoptedOnly || item.adopted))
            .slice(-limit)
            .reverse();
    }

    getOptimizationHistory(limit = 50) {
        return this._readJsonList(this.reflectionsLogPath).slice(-limit);
    }
}

module.exports = {
    HarnessReflection,
    sanitizeDomainSlug,
    assertNoAnswerOrGraderLeak
};
