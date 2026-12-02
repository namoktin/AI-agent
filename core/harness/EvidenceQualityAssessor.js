/**
 * core/harness/EvidenceQualityAssessor.js
 * Phase 5: 7-Axis Modality-Aware Evidence Quality Assessment Engine
 * Replaces crude tool-count / hardcoded 0.40 heuristics with genuine claim-evidence verification across:
 *   1. external_citation
 *   2. computational
 *   3. coding
 *   4. file_creation
 *   5. data_reasoning
 *   6. web_research
 *
 * Scores 7 axes [0..1]:
 *   - sourceValidity
 *   - sourceRelevance
 *   - claimEvidenceAlignment
 *   - evidenceCompleteness
 *   - temporalValidity
 *   - citationIntegrity
 *   - contradictionDetection (1.0 = no contradiction)
 */

const path = require('path');

const FAKE_URL_RE = /(?:\.fake\b|\.invalid\b|\.example\b|example\.com|mock-url|fakeurl|unverified-doc)/i;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const DOI_RE = /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+\b/g;
const PMID_RE = /\bPMID:\s*\d+\b/gi;
const STOPWORDS = new Set([
    'that', 'this', 'with', 'from', 'have', 'been', 'were', 'what', 'when', 'where', 'which',
    'will', 'would', 'could', 'should', 'about', 'into', 'over', 'under', 'after', 'before',
    'using', 'create', 'write', 'find', 'explain', 'analyze', 'verified', 'verify', 'task'
]);

function clamp01(v) {
    if (!Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(1, v));
}

function round4(v) {
    return Math.round(clamp01(v) * 10000) / 10000;
}

function tokenizeSignificant(text = '') {
    return Array.from(new Set(
        String(text || '')
            .toLowerCase()
            .replace(/[^a-z0-9à-ỹ\s._-]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 3 && !STOPWORDS.has(w))
    ));
}

class EvidenceQualityAssessor {
    /**
     * Classify task into one of 6 distinct evidence modalities instead of forcing one template on all tasks.
     */
    static classifyTaskModality(task = {}) {
        const prompt = String(task.prompt || task.task || '');
        const category = String(task.category || task.domain || '').toLowerCase();

        if (task.modality && ['external_citation', 'computational', 'coding', 'file_creation', 'data_reasoning', 'web_research'].includes(task.modality)) {
            return task.modality;
        }
        if (task.requireArtifactOnDisk || category.includes('file_creation') || /\b(?:save\s+(?:to|on)\s+disk|create\s+[^\n]*(?:json|markdown|csv|file|artifact)\b|trên đĩa cứng)/i.test(prompt)) {
            return 'file_creation';
        }
        if (task.requiresCodeBlock || category.includes('coding') || /\b(?:implement|function|class|algorithm|lru\s+cache|python\s+function|javascript\s+function|unit\s+test|time\s+complexity)\b/i.test(prompt)) {
            return 'coding';
        }
        if (/\b(?:calculate|compute|ratio|decimal\s+places|average|median|probability|equation|freon|newton|solve|percent|integer)\b/i.test(prompt) || category === 'math' || category === 'multi_step') {
            if (!/\b(?:search|website|wikipedia|browse|openreview|arxiv|cited)\b/i.test(prompt)) {
                return 'computational';
            }
        }
        if (/\b(?:citation|cite|doi|pmid|quoted\s+text|verbatim|fact[\s-]?check|primary[\s-]?source|journal|paper)\b/i.test(prompt) || task.requiredCitation) {
            return 'external_citation';
        }
        if (task.requiredGrounding || category.includes('research') || category.includes('web_automation') || /\b(?:http|url|webpage|html|api|wikipedia|search|scrape|browse)\b/i.test(prompt)) {
            return 'web_research';
        }
        return 'data_reasoning';
    }

    /**
     * Perform 7-axis evidence quality audit tailored to the task's evidence modality.
     */
    static async assess({ task = {}, executionResult = {}, verifier = null, goalContract = null } = {}) {
        const modality = EvidenceQualityAssessor.classifyTaskModality(task);
        const prompt = String(task.prompt || task.task || '');
        const output = String(executionResult.output || executionResult.result || '').trim();
        const errors = Array.isArray(executionResult.errors) ? executionResult.errors : (executionResult.error ? [executionResult.error] : []);
        const toolCalls = Array.isArray(executionResult.toolCalls) ? executionResult.toolCalls : [];
        const evidenceItems = Array.isArray(executionResult.evidence) ? executionResult.evidence : [];
        const artifactPaths = Array.isArray(executionResult.artifactPaths) ? executionResult.artifactPaths : [];

        // Extract combined textual corpus from tool outputs + evidence items + execution logs
        const evidenceCorpusParts = [];
        for (const ev of evidenceItems) {
            evidenceCorpusParts.push(typeof ev === 'string' ? ev : JSON.stringify(ev));
        }
        for (const tc of toolCalls) {
            if (tc && typeof tc === 'object') {
                const snip = tc.outputSnippet || tc.output || tc.result || '';
                if (snip) evidenceCorpusParts.push(String(snip));
                if (tc.args) evidenceCorpusParts.push(JSON.stringify(tc.args));
            }
        }
        const evidenceCorpus = evidenceCorpusParts.join('\n');

        const urlsInOut = output.match(URL_RE) || [];
        const urlsInEvid = evidenceCorpus.match(URL_RE) || [];
        const allUrls = Array.from(new Set([...urlsInOut, ...urlsInEvid]));
        const dois = output.match(DOI_RE) || [];
        const pmids = output.match(PMID_RE) || [];
        const hasCodeBlock = /```[\w]*\n[\s\S]*?```/.test(output);
        const ranCode = toolCalls.some(t => /^(?:RUN_CODE|PYTHON|CODE_INTERPRETER|RUN_CMD)$/i.test(t?.name || t?.tool || ''));
        const ranExternalTool = toolCalls.some(t => /^(?:WEB_SEARCH|READ_URL|BROWSE_WEB|ACADEMIC_SEARCH|SEARCH_ARTIFACT|GET_MEDIA_TRANSCRIPT|EXTRACT_VIDEO_FRAMES|ANALYZE_IMAGE)$/i.test(t?.name || t?.tool || ''));

        // Physical file verification count (uses verifier if provided, otherwise checks real filesystem artifact state)
        let physicalValidFiles = 0;
        let physicalFailedFiles = 0;
        if (artifactPaths.length > 0) {
            const fs = require('fs');
            for (const ap of artifactPaths) {
                try {
                    if (verifier && typeof verifier.verifyPhysicalFileAsync === 'function') {
                        const vf = await verifier.verifyPhysicalFileAsync(ap);
                        if (vf && (vf.passed || vf.valid)) physicalValidFiles++;
                        else physicalFailedFiles++;
                    } else if (ap && fs.existsSync(ap) && fs.statSync(ap).size > 0) {
                        physicalValidFiles++;
                    } else {
                        physicalFailedFiles++;
                    }
                } catch (_) {
                    physicalFailedFiles++;
                }
            }
        }

        // --- AXIS 1: Source Validity ---
        let sourceValidity = 0.55;
        const hasFakeUrl = allUrls.some(u => FAKE_URL_RE.test(u));
        const realUrls = allUrls.filter(u => !FAKE_URL_RE.test(u));
        const hasNamedAuthority = /\b(?:Michaelis-Menten|IUPAC|NIH|NIST|PubMed|Crossref|Wikipedia|OpenReview|GitHub|WCAG|HTTP\s*(?:429|503)|Exponential Backoff)\b/i.test(output);
        if (modality === 'coding') {
            const hasAssertions = /\bassert\b|expect\(|unittest|test_/i.test(output);
            sourceValidity = hasCodeBlock
                ? (ranCode ? 0.96 : (hasAssertions ? 0.85 : 0.72))
                : 0.25;
        } else if (modality === 'file_creation') {
            if (artifactPaths.length > 0) {
                sourceValidity = physicalFailedFiles === 0 && physicalValidFiles > 0 ? 0.98 : 0.25;
            } else {
                sourceValidity = 0.2;
            }
        } else if (modality === 'computational') {
            const hasFormulaOrSteps = /=|\d+\.\d+|O\(|step\s*\d/i.test(output);
            sourceValidity = ranCode ? 0.96 : (hasFormulaOrSteps && hasCodeBlock ? 0.85 : (hasFormulaOrSteps ? 0.72 : 0.35));
        } else if (modality === 'external_citation' || modality === 'web_research') {
            if (hasFakeUrl && realUrls.length === 0 && evidenceItems.length === 0 && !ranExternalTool) {
                sourceValidity = 0.2;
            } else if (ranExternalTool || realUrls.length > 0 || dois.length > 0 || pmids.length > 0) {
                sourceValidity = (ranExternalTool && (realUrls.length > 0 || evidenceCorpus.length > 40)) ? 0.95 : 0.84;
            } else if (hasNamedAuthority && output.length >= 120) {
                // Grounded textbook / technical concepts without fabricated URLs
                sourceValidity = hasFakeUrl ? 0.25 : 0.62;
            } else {
                sourceValidity = 0.25;
            }
        } else {
            // data_reasoning / customer_support / error_recovery
            const groundedInToolsOrDomain = ranCode || ranExternalTool || evidenceItems.length > 0 || (output.length >= 80 && !hasFakeUrl);
            sourceValidity = groundedInToolsOrDomain ? (ranExternalTool || ranCode ? 0.94 : 0.80) : 0.35;
        }
        if (hasFakeUrl && realUrls.length === 0 && modality !== 'coding') {
            sourceValidity = Math.min(sourceValidity, 0.35);
        }

        // --- AXIS 2: Source Relevance ---
        const promptTokens = tokenizeSignificant(prompt);
        const relHaystack = (evidenceCorpus + '\n' + output).toLowerCase();
        const relHits = promptTokens.filter(t => relHaystack.includes(t)).length;
        const sourceRelevance = promptTokens.length > 0
            ? clamp01(0.25 + 0.75 * Math.min(1, relHits / Math.max(3, Math.ceil(promptTokens.length * 0.45))))
            : (output.length > 30 ? 0.8 : 0.2);

        // --- AXIS 3: Claim-Evidence Alignment ---
        let claimEvidenceAlignment = 0.5;
        const outTokens = tokenizeSignificant(output);
        if (evidenceCorpus.length > 20) {
            const evLower = evidenceCorpus.toLowerCase();
            const aligned = outTokens.filter(t => evLower.includes(t)).length;
            const alignRatio = outTokens.length > 0 ? aligned / Math.min(outTokens.length, 25) : 0.5;
            claimEvidenceAlignment = clamp01(0.55 + Math.min(0.45, alignRatio * 0.7));
        } else if (modality === 'coding' && hasCodeBlock) {
            // Check that complexity/narrative mentions identifiers present in the code block itself!
            const codeMatch = output.match(/```[\w]*\n([\s\S]*?)```/);
            const codeBody = codeMatch ? codeMatch[1].toLowerCase() : '';
            const expectedComps = Array.isArray(task.expectedComponents) ? task.expectedComponents : [];
            const codeHits = expectedComps.filter(c => codeBody.includes(String(c).toLowerCase()) || output.toLowerCase().includes(String(c).toLowerCase())).length;
            claimEvidenceAlignment = expectedComps.length > 0 ? clamp01(0.35 + 0.65 * (codeHits / expectedComps.length)) : 0.82;
        } else if (modality === 'file_creation' && physicalValidFiles > 0) {
            claimEvidenceAlignment = 0.92;
        } else if (modality === 'data_reasoning' || modality === 'computational') {
            const expComps = Array.isArray(task.expectedComponents) ? task.expectedComponents : [];
            const hitRatio = expComps.length > 0
                ? expComps.filter(c => output.toLowerCase().includes(String(c).toLowerCase())).length / expComps.length
                : 0.75;
            claimEvidenceAlignment = clamp01(0.35 + 0.60 * hitRatio);
        } else if ((task.requireEvidence || task.requiredGrounding) && toolCalls.length === 0 && evidenceItems.length === 0) {
            claimEvidenceAlignment = 0.38;
        } else {
            claimEvidenceAlignment = output.length >= 60 ? 0.72 : 0.35;
        }

        // Verify via IndependentVerifier terminal check when a FINAL ANSWER value is present (correctly reading `.passed`!)
        const finalAnsMatch = output.match(/FINAL ANSWER:\s*([^\n\r]+)/i);
        if (finalAnsMatch && verifier && typeof verifier.verifyTerminalAnswerEvidence === 'function') {
            const extractedAns = finalAnsMatch[1].trim();
            const termAudit = verifier.verifyTerminalAnswerEvidence(
                extractedAns,
                evidenceItems.map(e => (typeof e === 'object' ? { ...e, sources: [e] } : { sources: [e] })),
                toolCalls.map(tc => ({ tool: tc.name || tc.tool, output: tc.outputSnippet || tc.output || '' })),
                { objective: prompt }
            );
            if (termAudit && termAudit.passed === true) {
                claimEvidenceAlignment = Math.max(claimEvidenceAlignment, 0.94);
            } else if (termAudit && termAudit.passed === false && toolCalls.length > 0 && evidenceCorpus.length > 40) {
                // Terminal answer contradicted collected tool output -> cap alignment
                claimEvidenceAlignment = Math.min(claimEvidenceAlignment, 0.45);
            }
        }

        // --- AXIS 4: Evidence Completeness ---
        let evidenceCompleteness = 0.5;
        const expComps = Array.isArray(task.expectedComponents) ? task.expectedComponents : [];
        const compCoverage = expComps.length > 0
            ? expComps.filter(c => output.toLowerCase().includes(String(c).toLowerCase())).length / expComps.length
            : (output.length >= 80 ? 1.0 : 0.4);
        if (modality === 'file_creation') {
            evidenceCompleteness = (physicalValidFiles > 0 && compCoverage >= 0.5) ? clamp01(0.5 + 0.5 * compCoverage) : 0.3;
        } else if (modality === 'coding') {
            const hasAssertions = /\bassert\b|unittest|expect\(/i.test(output);
            evidenceCompleteness = clamp01(compCoverage * (hasCodeBlock ? 0.85 : 0.45) + (hasAssertions ? 0.15 : 0));
        } else {
            evidenceCompleteness = clamp01(0.25 + 0.75 * compCoverage);
        }

        // --- AXIS 5: Temporal Validity ---
        let temporalValidity = 0.9;
        const dateConstraintMatch = prompt.match(/\b(19\d\d|20[0-2]\d)\b/g);
        if (dateConstraintMatch && dateConstraintMatch.length > 0) {
            const targetYear = dateConstraintMatch[0];
            if (output.includes(targetYear) || evidenceCorpus.includes(targetYear)) {
                temporalValidity = 0.98;
            } else if (/\b(?:deprecated|removed in 202[5-9]|current year only)\b/i.test(output)) {
                temporalValidity = 0.55;
            } else {
                temporalValidity = 0.78;
            }
        }

        // --- AXIS 6: Citation Integrity ---
        let citationIntegrity = 0.88;
        if (hasFakeUrl) citationIntegrity = Math.min(0.18, citationIntegrity - 0.70);
        if (/\[TOOL (?:RESULT|FILE):/i.test(output)) citationIntegrity -= 0.35;
        if (/\b(?:as an ai|cannot access the internet|fabricated|placeholder_url)\b/i.test(output)) citationIntegrity -= 0.3;
        if (dois.length > 0 || realUrls.length > 0 || ranExternalTool || ranCode) {
            citationIntegrity = Math.min(1.0, citationIntegrity + 0.1);
        }
        if ((modality === 'external_citation' || modality === 'web_research') && !ranExternalTool && realUrls.length === 0 && dois.length === 0 && evidenceItems.length === 0) {
            citationIntegrity = Math.min(citationIntegrity, 0.35);
        }
        citationIntegrity = clamp01(citationIntegrity);

        // --- AXIS 7: Contradiction Detection (1.0 = zero contradictions) ---
        let contradictionDetection = 1.0;
        const hasCrash = /\b(?:Traceback \(most recent call last\)|SyntaxError|IndexError|KeyError|AssertionError)\b/i.test(output);
        const hasRefusal = /\b(?:unable to determine|insufficient information|cannot be determined|cannot fulfill|i cannot verify)\b/i.test(output);
        if (hasCrash) contradictionDetection -= 0.45;
        if (hasRefusal) contradictionDetection -= 0.4;
        if (errors.length > 0 && !executionResult.infraFailure) contradictionDetection -= Math.min(0.4, errors.length * 0.2);
        if (goalContract && hasCodeBlock && typeof goalContract.detectMockAntiPatterns === 'function') {
            const codeM = output.match(/```[\w]*\n([\s\S]*?)```/);
            const mockIssues = codeM ? goalContract.detectMockAntiPatterns(codeM[1]) : [];
            if (mockIssues.length > 0) contradictionDetection -= 0.5;
        }
        if (physicalFailedFiles > 0) contradictionDetection -= 0.35;
        contradictionDetection = clamp01(contradictionDetection);

        // Weighted Evidence Quality score (tailored lightly by modality, zero hardcoded 0.40 floor)
        let weights = {
            sourceValidity: 0.20,
            sourceRelevance: 0.14,
            claimEvidenceAlignment: 0.22,
            evidenceCompleteness: 0.16,
            temporalValidity: 0.06,
            citationIntegrity: 0.10,
            contradictionDetection: 0.12
        };
        if (modality === 'coding' || modality === 'computational') {
            weights = {
                sourceValidity: 0.18,
                sourceRelevance: 0.12,
                claimEvidenceAlignment: 0.26,
                evidenceCompleteness: 0.20,
                temporalValidity: 0.04,
                citationIntegrity: 0.06,
                contradictionDetection: 0.14
            };
        } else if (modality === 'file_creation') {
            weights = {
                sourceValidity: 0.26,
                sourceRelevance: 0.10,
                claimEvidenceAlignment: 0.22,
                evidenceCompleteness: 0.20,
                temporalValidity: 0.04,
                citationIntegrity: 0.06,
                contradictionDetection: 0.12
            };
        }

        const axes = {
            sourceValidity: round4(sourceValidity),
            sourceRelevance: round4(sourceRelevance),
            claimEvidenceAlignment: round4(claimEvidenceAlignment),
            evidenceCompleteness: round4(evidenceCompleteness),
            temporalValidity: round4(temporalValidity),
            citationIntegrity: round4(citationIntegrity),
            contradictionDetection: round4(contradictionDetection)
        };

        let score = 0;
        for (const [k, w] of Object.entries(weights)) {
            score += axes[k] * w;
        }
        if (!output) score = 0;
        if (executionResult.success === false) score = Math.min(score, 0.25);

        return {
            modality,
            score: round4(score),
            verified: score >= 0.7 && axes.contradictionDetection >= 0.7 && executionResult.success !== false,
            axes,
            signals: {
                toolCallsCount: toolCalls.length,
                evidenceItemsCount: evidenceItems.length,
                realUrlsCount: realUrls.length,
                hasFakeUrl,
                hasCodeBlock,
                ranCode,
                ranExternalTool,
                physicalValidFiles
            }
        };
    }
}

module.exports = {
    EvidenceQualityAssessor,
    classifyTaskModality: EvidenceQualityAssessor.classifyTaskModality
};
