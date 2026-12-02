/**
 * core/harness/HarnessReflection.js
 * Phase 8 Long-Term Evolutionary Harnessing-Level Memory:
 * Strictly separated from Execution Memory (memory/experiences.json — all 49 historical records stay intact!).
 * Tracks:
 * - Good vs failed harness configs, experiment conditions, adoption/rejection rationale, deltas, regressions, domain applicability
 * - Recurring failure pattern recognition from sanitized execution traces
 * - Recommendation of historically effective improvements
 * - Degradation / staleness detection & quarantine of configurations whose live quality declined
 * - Consolidation, deduplication, and bounded retention policy so Harness memory stays fast & clean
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
     */
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.rootDir = options.rootDir || path.join(this.baseDir, 'memory', 'harness');
        this.libraryDir = path.join(this.rootDir, 'library');
        this.reflectionsLogPath = path.join(this.rootDir, 'reflections.json');
        this.quarantinePath = path.join(this.rootDir, 'quarantined_configs.json');
        this.skillLibrary = options.skillLibrary || null;
        this.maxReflections = Number(options.maxReflections || 300);
        this.maxDomainHarnesses = Number(options.maxDomainHarnesses || 15);
        fs.mkdirSync(this.libraryDir, { recursive: true });
    }

    _atomicWrite(filePath, content) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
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
     * Distill evidence-supported lesson & full experiment metadata from a Propose-Probe-Compose-Adopt round.
     */
    recordOptimizationOutcome(outcome = {}) {
        const domain = sanitizeDomainSlug(outcome.domain || 'general');
        const lesson = {
            id: `href_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            timestamp: new Date().toISOString(),
            optimizationRunId: outcome.optimizationRunId || null,
            experimentId: outcome.experimentId || null,
            experimentConditions: outcome.experimentConditions || null,
            domain,
            adopted: Boolean(outcome.adopted),
            adoptedVersion: outcome.adoptedVersion || null,
            baselineVersion: outcome.baselineVersion || null,
            checksum: outcome.adoptedSnapshot?.checksum || outcome.checksum || null,
            cue: String(outcome.cue || outcome.triggerReason || `When handling ${domain} tasks`).trim(),
            lesson: String(outcome.lesson || outcome.summary || '').trim(),
            evidence: String(outcome.evidence || '').trim(),
            confidence: outcome.confidence || (outcome.adopted ? 'high' : 'low'),
            componentTargets: Array.isArray(outcome.componentTargets) ? outcome.componentTargets : [],
            metricsDelta: outcome.metricsDelta || {},
            rejectedReasons: outcome.rejectedReasons || [],
            regressionDetected: Boolean(outcome.regressionDetected || (outcome.metricsDelta?.weightedDelta < 0)),
            status: outcome.adopted ? 'active_proven' : 'rejected_candidate'
        };

        if (!lesson.lesson || !lesson.evidence) {
            throw new Error('HarnessReflection requires non-empty lesson and empirical evidence');
        }
        assertNoAnswerOrGraderLeak(lesson);

        const logEntries = this._readJsonList(this.reflectionsLogPath);
        logEntries.push(lesson);
        const consolidated = this._consolidateEntries(logEntries, this.maxReflections);
        this._atomicWrite(this.reflectionsLogPath, JSON.stringify(consolidated, null, 2));

        // If adopted, persist per-domain Harness² snapshot & rebuild domain INDEX.md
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
                    experimentId: lesson.experimentId,
                    metricsDelta: lesson.metricsDelta,
                    components: outcome.adoptedSnapshot.components
                }, null, 2)
            );

            const md = [
                `# Harness Reflection — ${domain} (${entryId})`,
                '',
                `- **adopted**: \`${lesson.adoptedVersion}\``,
                `- **experimentId**: \`${lesson.experimentId || 'n/a'}\``,
                `- **cue**: ${lesson.cue}`,
                `- **lesson**: ${lesson.lesson}`,
                `- **evidence**: ${lesson.evidence}`,
                `- **confidence**: ${lesson.confidence}`,
                `- **components**: ${lesson.componentTargets.join(', ') || 'none'}`,
                `- **delta**: ${JSON.stringify(lesson.metricsDelta)}`,
                ''
            ].join('\n');
            this._atomicWrite(path.join(entryDir, 'EXPERIENCE.md'), md);
            this._pruneDomainHarnesses(domain, this.maxDomainHarnesses);
            this._rebuildDomainIndex(domain);

            // Bridge proven gains cleanly into SkillLibrary procedural strategies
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

    /**
     * Deduplicate repetitive failed/rejected entries and enforce retention cap.
     */
    _consolidateEntries(entries = [], maxEntries = 300) {
        const seen = new Map();
        const ordered = [];
        for (const item of entries) {
            if (!item || typeof item !== 'object') continue;
            // Always preserve adopted records uniquely; deduplicate identical consecutive/duplicate rejected entries
            const dedupKey = item.adopted
                ? `adopted::${item.id || item.adoptedVersion}`
                : `rej::${item.domain}::${item.cue}::${(item.rejectedReasons || []).join('|').slice(0, 80)}`;
            if (seen.has(dedupKey)) {
                const existingIdx = seen.get(dedupKey);
                const prev = ordered[existingIdx];
                ordered[existingIdx] = {
                    ...item,
                    repeatCount: (prev.repeatCount || 1) + 1,
                    firstSeenAt: prev.firstSeenAt || prev.timestamp
                };
            } else {
                seen.set(dedupKey, ordered.length);
                ordered.push(item);
            }
        }
        return ordered.slice(-maxEntries);
    }

    _pruneDomainHarnesses(domain, keepMax = 15) {
        const harnessesDir = path.join(this.libraryDir, sanitizeDomainSlug(domain), 'harnesses');
        if (!fs.existsSync(harnessesDir)) return 0;
        const dirs = fs.readdirSync(harnessesDir).sort();
        let removed = 0;
        while (dirs.length - removed > keepMax) {
            const oldest = dirs[removed];
            try {
                fs.rmSync(path.join(harnessesDir, oldest), { recursive: true, force: true });
                removed++;
            } catch (_) { break; }
        }
        return removed;
    }

    /**
     * Detect recurring failure signatures across recent execution traces.
     */
    detectRecurringFailurePatterns(traces = [], minOccurrences = 2) {
        if (!Array.isArray(traces) || traces.length === 0) return [];
        const counts = new Map();
        for (const t of traces) {
            if (!t) continue;
            const dom = sanitizeDomainSlug(t.domain || 'general');
            const errStr = JSON.stringify(t.errors || t.error || '');
            const tags = [];
            if ((t.qualityScore ?? 50) < 75) tags.push('low_quality');
            if (t.verification && t.verification.verified === false) tags.push('verification_deficit');
            if (/429|503|quota|timeout/i.test(errStr)) tags.push('infra_quota_or_timeout');
            if (Number(t.tokenUsage?.totalTokens || t.tokensUsed || 0) > Number(t.tokenBudget || 8000)) tags.push('token_overrun');
            if ((t.toolCalls?.length || 0) === 0 && (t.qualityScore ?? 50) < 80) tags.push('zero_tool_guess');
            for (const tag of tags) {
                const k = `${dom}::${tag}`;
                counts.set(k, { domain: dom, pattern: tag, count: (counts.get(k)?.count || 0) + 1 });
            }
        }
        return Array.from(counts.values())
            .filter(p => p.count >= minOccurrences)
            .sort((a, b) => b.count - a.count);
    }

    /**
     * Recommend historically proven component targets & lessons for a domain/signature profile (ignoring quarantined harnesses).
     */
    recommendImprovementsFromHistory(domain = 'general', signatures = []) {
        const quarantined = new Set(this.getQuarantinedVersions().map(q => q.version));
        const lessons = this.getDomainLessons(domain, { limit: 30, adoptedOnly: true })
            .filter(l => !l.adoptedVersion || !quarantined.has(l.adoptedVersion))
            .filter(l => (l.metricsDelta?.weightedDelta || 0) > 0 && !l.regressionDetected);

        return lessons
            .map(l => {
                const cueLow = `${l.cue} ${l.lesson}`.toLowerCase();
                const sigMatch = signatures.filter(s => cueLow.includes(s.replace(/_/g, ' ')) || cueLow.includes(s)).length;
                return {
                    ...l,
                    relevanceScore: (l.metricsDelta?.weightedDelta || 0) + sigMatch * 5
                };
            })
            .sort((a, b) => b.relevanceScore - a.relevanceScore)
            .slice(0, 6);
    }

    /**
     * Quarantine stale or degrading adopted harness versions so they are never reused.
     */
    quarantineHarness(versionId, reason = 'Post-adoption regression detected') {
        if (!versionId) return null;
        const list = this._readJsonList(this.quarantinePath);
        if (!list.some(x => x.version === versionId)) {
            list.push({ version: versionId, reason, quarantinedAt: new Date().toISOString() });
            this._atomicWrite(this.quarantinePath, JSON.stringify(list.slice(-100), null, 2));
        }
        // Mark corresponding reflection entries as degraded
        const all = this._readJsonList(this.reflectionsLogPath);
        let modified = false;
        for (const item of all) {
            if (item.adoptedVersion === versionId) {
                item.status = 'quarantined_degraded';
                item.regressionDetected = true;
                item.quarantineReason = reason;
                modified = true;
            }
        }
        if (modified) {
            this._atomicWrite(this.reflectionsLogPath, JSON.stringify(all, null, 2));
        }
        return { quarantined: true, version: versionId, reason };
    }

    getQuarantinedVersions() {
        return this._readJsonList(this.quarantinePath);
    }

    /**
     * Evaluate recent traces to decide whether autonomous optimization should be self-scheduled due to degradation or recurring errors.
     */
    detectDegradationAndRecommendTrigger(traces = [], activeVersion = null) {
        if (!Array.isArray(traces) || traces.length < 3) {
            return { shouldOptimize: false, reason: 'insufficient_trace_sample' };
        }
        const recent = traces.slice(-8);
        const failCount = recent.filter(t => (t.qualityScore ?? 50) < 75 || (t.errors?.length || 0) > 0 || t.verificationStatus === 'FAILED' || t.verificationStatus === 'UNKNOWN' || t.verification?.verified === false).length;
        const avgQuality = recent.reduce((s, t) => s + Number(t.qualityScore ?? 50), 0) / recent.length;
        const patterns = this.detectRecurringFailurePatterns(recent, 2);

        if (failCount >= 3 || avgQuality < 74 || patterns.length > 0) {
            return {
                shouldOptimize: true,
                reason: `autonomous_degradation_detected (fails=${failCount}/${recent.length}, avgQuality=${avgQuality.toFixed(1)}, active=${activeVersion || 'unknown'})`,
                recurringPatterns: patterns,
                avgQuality: Math.round(avgQuality * 100) / 100
            };
        }
        return { shouldOptimize: false, reason: 'system_performing_within_target', avgQuality: Math.round(avgQuality * 100) / 100 };
    }

    consolidateAndPrune() {
        const all = this._readJsonList(this.reflectionsLogPath);
        const consolidated = this._consolidateEntries(all, this.maxReflections);
        this._atomicWrite(this.reflectionsLogPath, JSON.stringify(consolidated, null, 2));
        let prunedDomains = 0;
        if (fs.existsSync(this.libraryDir)) {
            for (const d of fs.readdirSync(this.libraryDir)) {
                prunedDomains += this._pruneDomainHarnesses(d, this.maxDomainHarnesses);
            }
        }
        return {
            beforeCount: all.length,
            afterCount: consolidated.length,
            prunedDomainSnapshots: prunedDomains
        };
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
