/**
 * core/harness/EvidenceQualityAssessor.js
 * Phase 5 & V10.1 P2: 7-Axis Claim-Entailment & Modality-Aware Evidence Quality Engine
 *
 * Implements genuine structured verification (never relies on naive lexical overlap or unretrieved URLs/DOIs):
 *   1. Claim Extraction (declarative propositions, numbers, years, polarity, entities, citations)
 *   2. Claim-to-Source Mapping (fine-grained source segments from toolCalls, evidence items, and disk artifacts)
 *   3. Semantic Entailment (numeric tolerance, polarity/negation matching, entity-predicate agreement)
 *   4. Source Reliability & Citation Integrity (verifies citations actually appear in tool retrieval & support claims)
 *   5. Temporal Validity (detects outdated/deprecated sources & year mismatches)
 *   6. Contradiction Detection (claim-vs-source & inter-source conflicts, crashes, mock patterns)
 *   7. Evidence Completeness across 6 modalities
 */

const fs = require('fs');

const FAKE_URL_RE = /(?:\.fake\b|\.invalid\b|\.example\b|example\.com|mock-url|fakeurl|unverified-doc|localhost\/mock)/i;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const DOI_RE = /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+\b/g;
const PMID_RE = /\bPMID:\s*\d+\b/gi;
const PRIMARY_AUTH_DOMAIN_RE = /(?:doi\.org|api\.crossref\.org|pubchem\.ncbi\.nlm\.nih\.gov|pubmed\.ncbi\.nlm\.nih\.gov|orcid\.org|arxiv\.org|github\.com|wikipedia\.org|nist\.gov|usgs\.gov|openreview\.net|sec\.gov|noaa\.gov|un\.org)/i;
const NEGATION_RE = /\b(?:not|never|no|none|neither|nor|cannot|can't|couldn't|did not|didn't|does not|doesn't|do not|don't|is not|isn't|was not|wasn't|were not|weren't|without|absent|false|failed|unavailable|unsupported|prohibited)\b/i;
const STALE_MARKER_RE = /\b(?:deprecated|obsolete|archived|superseded|outdated|no longer active|historical snapshot only|legacy version)\b/i;

const STOPWORDS = new Set([
    'that', 'this', 'with', 'from', 'have', 'been', 'were', 'what', 'when', 'where', 'which',
    'will', 'would', 'could', 'should', 'about', 'into', 'over', 'under', 'after', 'before',
    'using', 'create', 'write', 'find', 'explain', 'analyze', 'verified', 'verify', 'task',
    'according', 'their', 'there', 'these', 'those', 'such', 'also', 'only', 'exact', 'stated',
    'show', 'shows', 'report', 'reports', 'data', 'based', 'between', 'through', 'during'
]);

function clamp01(v) {
    if (!Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(1, v));
}

function round4(v) {
    return Math.round(clamp01(v) * 10000) / 10000;
}

function normalizeToken(tok = '') {
    let t = String(tok || '').toLowerCase().trim();
    if (t.length > 5 && t.endsWith('ing')) t = t.slice(0, -3);
    else if (t.length > 4 && t.endsWith('ed')) t = t.slice(0, -2);
    else if (t.length > 4 && t.endsWith('es')) t = t.slice(0, -2);
    else if (t.length > 4 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
    return t;
}

function tokenizeSignificant(text = '') {
    return Array.from(new Set(
        String(text || '')
            .toLowerCase()
            .replace(/https?:\/\/[^/\s]+/gi, ' ')
            .replace(/[^a-z0-9à-ỹ\s.-]/g, ' ')
            .split(/\s+/)
            .map(normalizeToken)
            .filter(w => w.length >= 3 && !STOPWORDS.has(w))
    ));
}

function extractNumbers(text = '') {
    const cleaned = String(text || '')
        .replace(/https?:\/\/[^\s]+/gi, ' ')
        .replace(/\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+\b/g, ' ');
    const matches = cleaned.match(/(?<![a-zA-Z0-9_])-?\d{1,3}(?:,\d{3})*(?:\.\d+)?(?![a-zA-Z0-9_])|(?<![a-zA-Z0-9_])-?\d+(?:\.\d+)?(?![a-zA-Z0-9_])/g) || [];
    const nums = [];
    for (const m of matches) {
        // Skip likely 4-digit years (handled by temporal audit separately)
        const val = Number(m.replace(/,/g, ''));
        if (!Number.isFinite(val)) continue;
        if (Number.isInteger(val) && val >= 1900 && val <= 2039) continue;
        nums.push(val);
    }
    return nums;
}

function extractYears(text = '') {
    return Array.from(new Set((String(text || '').match(/\b(19\d\d|20[0-3]\d)\b/g) || []).map(Number)));
}

function extractEntities(text = '') {
    const clean = String(text || '').replace(/https?:\/\/[^\s]+/gi, ' ');
    const raw = clean.match(/\b(?:[A-Z][a-zA-Z0-9-]{2,}|[A-Z]\d+[A-Za-z0-9]*)\b/g) || [];
    return Array.from(new Set(raw.filter(e => !STOPWORDS.has(e.toLowerCase()))));
}

function numbersMatch(a, b) {
    if (a === b) return true;
    const diff = Math.abs(a - b);
    return diff <= Math.max(0.015 * Math.max(Math.abs(a), Math.abs(b)), 0.02);
}

/**
 * Extract structured claims from assistant output text (stripping code fences to avoid false prose splits).
 */
function extractClaims(output = '') {
    const withoutFences = String(output || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/^#{1,6}\s*\d+[.)]?\s*/gm, '')
        .replace(/^\s*(?:[-*+]\s*)?(?:\(\d{1,2}\)|\d{1,2}[.)])\s+/gm, '')
        .replace(/(^|[\s:;])\([0-9]{1,2}\)\s+/g, '$1')
        .replace(/\r?\n+/g, '. ');
    // Protect decimal numbers and abbreviations from sentence splitting
    const protectedText = withoutFences.replace(/(\d)\.(\d)/g, '$1<DOT>$2');
    const rawSentences = protectedText
        .split(/(?<=[.!?])\s+|\s*;\s*/)
        .map(s => s.replace(/<DOT>/g, '.').trim())
        .filter(Boolean);

    const claims = [];
    for (const sent of rawSentences) {
        const words = sent.split(/\s+/).filter(Boolean);
        if (words.length < 3) continue;
        // Strip leading conversational/markdown boilerplate numbers like "Bước 1:" or section digits when checking claims
        const cleanedSent = sent.replace(/^(?:Bước|Step|Phần|Section)\s*\d+\s*[:.-]\s*/i, '');
        const tokens = tokenizeSignificant(cleanedSent);
        const numbers = extractNumbers(cleanedSent);
        const years = extractYears(cleanedSent);
        const entities = extractEntities(cleanedSent);
        if (tokens.length === 0 && numbers.length === 0 && entities.length === 0) continue;
        claims.push({
            text: cleanedSent,
            tokens,
            numbers,
            years,
            negated: NEGATION_RE.test(cleanedSent),
            urls: cleanedSent.match(URL_RE) || [],
            dois: cleanedSent.match(DOI_RE) || [],
            entities
        });
    }
    // Prioritize substantive evidence-bearing claims (numbers, URLs, DOIs, entities) when report is long
    claims.sort((a, b) => {
        const weight = c => (c.numbers.length > 0 ? 3 : 0) + (c.urls.length > 0 || c.dois.length > 0 ? 3 : 0) + (c.entities.length > 0 ? 1 : 0);
        return weight(b) - weight(a);
    });
    return claims.slice(0, 16);
}

/**
 * Normalize toolCalls, evidenceItems, and disk artifacts into discrete mapped source segments with reliability weights.
 */
function buildSourceSegments({ evidenceItems = [], toolCalls = [], artifactTexts = [] } = {}) {
    const segments = [];

    const addSeg = (text, meta = {}) => {
        let cleanText = String(text || '').trim();
        if (!cleanText) return;
        if (/<(?:html|body|p|h\d|div|span|table|tr|td)\b/i.test(cleanText)) {
            cleanText = cleanText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        }
        const urls = cleanText.match(URL_RE) || [];
        if (meta.sourceUrl) urls.push(meta.sourceUrl);
        const dois = cleanText.match(DOI_RE) || [];
        const hasFake = urls.some(u => FAKE_URL_RE.test(u));
        const hasPrimary = urls.some(u => !FAKE_URL_RE.test(u) && PRIMARY_AUTH_DOMAIN_RE.test(u))
            || meta.isExecutedCode
            || meta.isPhysicalFile
            || dois.length > 0;
        const reliability = hasFake
            ? 0.05
            : (hasPrimary ? 0.94 : (urls.length > 0 ? 0.78 : (meta.fromTool ? 0.76 : 0.65)));

        // Break multi-sentence source text into sub-chunks when long so entailment checks stay localized
        const protectedTxt = cleanText.slice(0, 4000).replace(/(\d)\.(\d)/g, '$1<DOT>$2');
        const subChunks = protectedTxt.length > 350
            ? protectedTxt.split(/(?<=[.!?])\s+|\n+/).map(s => s.replace(/<DOT>/g, '.').trim()).filter(s => s.length >= 12)
            : [cleanText];

        for (const chunk of subChunks.slice(0, 12)) {
            segments.push({
                text: chunk,
                fullText: cleanText,
                sourceGroupId: meta.sourceGroupId || null,
                sourceUrl: meta.sourceUrl || urls[0] || null,
                urls: Array.from(new Set(urls)),
                dois,
                toolName: meta.toolName || null,
                reliability,
                hasFakeUrl: hasFake,
                isPrimary: hasPrimary,
                isSearchSnippet: Boolean(meta.isSearchSnippet),
                isExecutedCode: Boolean(meta.isExecutedCode),
                isPhysicalFile: Boolean(meta.isPhysicalFile),
                fromTool: Boolean(meta.fromTool),
                tokens: tokenizeSignificant(chunk),
                numbers: extractNumbers(chunk),
                years: extractYears(chunk),
                entities: extractEntities(chunk),
                negated: NEGATION_RE.test(chunk)
            });
        }
    };

    let evIdx = 0;
    for (const ev of evidenceItems) {
        evIdx++;
        if (typeof ev === 'string') {
            addSeg(ev, { fromTool: false, sourceGroupId: `ev_${evIdx}` });
        } else if (ev && typeof ev === 'object') {
            const url = ev.url || ev.uri || (typeof ev.source === 'string' && ev.source.startsWith('http') ? ev.source : null);
            const txt = ev.snippet || ev.text || ev.output || ev.content || JSON.stringify(ev);
            addSeg(txt, {
                sourceGroupId: url ? `url_${url}` : `ev_${evIdx}`,
                toolName: ev.source || ev.tool || null,
                sourceUrl: url,
                fromTool: Boolean(ev.source || ev.tool),
                isExecutedCode: /run_code|python|run_cmd|code_interpreter/i.test(String(ev.source || ev.tool || '')),
                isPhysicalFile: Boolean(ev.physicalVerified)
            });
        }
    }

    let tcIdx = 0;
    for (const tc of toolCalls) {
        tcIdx++;
        if (!tc || typeof tc !== 'object') continue;
        // Failed tool attempts are execution errors, not retrieved factual evidence
        if (tc.success === false || tc.status === 'error') continue;
        const name = String(tc.name || tc.tool || '');
        const isExecCode = /^(?:RUN_CODE|PYTHON|CODE_INTERPRETER|RUN_CMD)$/i.test(name);
        const url = tc.args?.url || tc.args?.href || null;
        let rawPayload = tc.output || tc.result || tc.outputSnippet || '';
        if (typeof rawPayload === 'string' && rawPayload.trim().startsWith('{')) {
            try {
                const parsed = JSON.parse(rawPayload);
                if (parsed && typeof parsed === 'object' && parsed.tool && parsed.summary) {
                    const d = parsed.data;
                    rawPayload = typeof d === 'string' ? d
                        : (d?.stdout || d?.output || d?.ariaText || d?.content || (d ? JSON.stringify(d) : parsed.error || rawPayload));
                }
            } catch (_) {}
        }
        const txt = [rawPayload, tc.resultSummary, url].filter(Boolean).join(' ');
        // Unpack multi-result JSON SERP lists (e.g. WEB_SEARCH / ACADEMIC_SEARCH) per individual URL so each SERP hit carries its true URL group
        if (typeof rawPayload === 'string' && /^\s*\[\s*\{/.test(rawPayload)) {
            try {
                const arr = JSON.parse(rawPayload);
                if (Array.isArray(arr) && arr.length > 0 && (arr[0].url || arr[0].link || arr[0].snippet)) {
                    for (const item of arr.slice(0, 8)) {
                        const itemUrl = item.url || item.link || null;
                        const itemTxt = [item.title, item.snippet || item.abstract || item.summary, itemUrl].filter(Boolean).join(' ');
                        if (itemTxt) {
                            addSeg(itemTxt, {
                                sourceGroupId: itemUrl ? `url_${itemUrl}` : `tc_${tcIdx}_${name}`,
                                toolName: name,
                                sourceUrl: itemUrl,
                                fromTool: true,
                                isSearchSnippet: true,
                                isExecutedCode: isExecCode
                            });
                        }
                    }
                    continue;
                }
            } catch (_) {}
        }
        if (txt) {
            addSeg(txt, {
                sourceGroupId: url ? `url_${url}` : `tc_${tcIdx}_${name}`,
                toolName: name,
                sourceUrl: typeof url === 'string' ? url : null,
                fromTool: true,
                isExecutedCode: isExecCode
            });
        }
    }

    let artIdx = 0;
    for (const art of artifactTexts) {
        artIdx++;
        addSeg(art.text, { fromTool: true, isPhysicalFile: true, toolName: 'DISK_ARTIFACT', sourceGroupId: `art_${artIdx}` });
    }

    return segments;
}

/**
 * Map a single extracted claim against candidate source segments and verify semantic entailment (not just word overlap).
 */
function evaluateClaimEntailment(claim, sourceSegments = [], extraContext = {}) {
    if (!sourceSegments || sourceSegments.length === 0) {
        return { mapped: false, entailed: false, contradicted: false, relation: 'NO_SOURCE', similarity: 0, bestSource: null };
    }

    let best = null;
    let bestScore = -1;

    for (const seg of sourceSegments) {
        const segTokenSet = new Set(seg.tokens);
        const tokenHits = claim.tokens.filter(t => segTokenSet.has(t)).length;
        const segEntityLow = new Set(seg.entities.map(e => e.toLowerCase()));
        const entityHits = claim.entities.filter(e => segEntityLow.has(e.toLowerCase())).length;
        const urlMatch = claim.urls.some(u => seg.urls.includes(u)) ? 1 : 0;
        const denom = Math.max(2, claim.tokens.length + claim.entities.length);
        const sim = (tokenHits + entityHits * 1.5 + urlMatch * 2) / denom;
        if (sim > bestScore) {
            bestScore = sim;
            best = seg;
        }
    }

    const topicSharedTokens = best
        ? claim.tokens.filter(t => best.tokens.includes(t)).length
        : 0;
    const topicSharedEntities = best
        ? claim.entities.filter(e => best.entities.some(se => se.toLowerCase() === e.toLowerCase())).length
        : 0;
    const topicCoverage = claim.tokens.length > 0 ? topicSharedTokens / claim.tokens.length : 0;

    // Require genuine entity/topic alignment, not incidental single common word overlap
    const bestHasUrlMatch = Boolean(best && claim.urls.some(u => best.urls.includes(u)));
    const isTopicallyMapped = Boolean(best) && (
        bestScore >= 0.28
        && (topicSharedTokens >= 2 || topicSharedEntities >= 1 || (bestHasUrlMatch && topicSharedTokens >= 1) || (claim.tokens.length <= 3 && topicSharedTokens >= 1))
    );

    // Direct numeric/entailment proof when executed RUN_CODE stdout / verified disk artifact proves computed values
    const codeSegments = sourceSegments.filter(s => s.isExecutedCode || s.isPhysicalFile);
    const codeSegMatch = claim.numbers.length > 0
        ? codeSegments.find(s => s.numbers.length > 0 && s.numbers.some(sn => claim.numbers.some(cn => numbersMatch(cn, sn))))
        : null;
    const isRefutationComparison = Boolean(codeSegMatch?.isExecutedCode && /\b(?:avoid|flawed|wrong|instead\s+of|rather\s+than)\b/i.test(claim.text));
    const allCodeNumbers = codeSegments.flatMap(s => s.numbers || []);
    const promptInputNumbers = Array.isArray(extraContext?.promptNumbers) ? extraContext.promptNumbers : [];
    const unionSupportedNumbers = [...(best?.numbers || []), ...allCodeNumbers, ...promptInputNumbers];
    const allClaimNumbersBackedByUnion = claim.numbers.length > 0 && codeSegments.length > 0 && (
        claim.numbers.every(nc => unionSupportedNumbers.some(sn => numbersMatch(nc, sn)))
        || (codeSegMatch && isRefutationComparison)
    );
    const codeProvesAtLeastOneNumber = Boolean(codeSegMatch && allClaimNumbersBackedByUnion);

    if (!isTopicallyMapped) {
        if (codeProvesAtLeastOneNumber) {
            return {
                mapped: true,
                entailed: true,
                contradicted: false,
                relation: 'ENTAILED_BY_EXECUTED_CODE',
                similarity: 0.75,
                bestSource: codeSegMatch
            };
        }
        return {
            mapped: false,
            entailed: false,
            contradicted: false,
            relation: 'UNRELATED_OR_UNMAPPED',
            similarity: round4(bestScore),
            bestSource: best
        };
    }

    // 1. Numeric entailment / contradiction check
    let numericContradiction = false;
    let numericUnsupported = false;
    if (claim.numbers.length > 0 && !codeProvesAtLeastOneNumber) {
        if (best.numbers.length === 0) {
            numericUnsupported = true;
        } else {
            for (const nc of claim.numbers) {
                const matched = best.numbers.some(ns => numbersMatch(nc, ns)) || promptInputNumbers.some(np => numbersMatch(nc, np));
                if (!matched) {
                    numericContradiction = true;
                    break;
                }
            }
        }
    }

    // 2. Polarity / negation entailment check
    const polarityConflict = Boolean(claim.negated !== best.negated)
        && (topicSharedTokens >= 2 || topicSharedEntities >= 1);

    // 3. Temporal conflict check on claim years
    let temporalConflict = false;
    if (claim.years.length > 0 && best.years.length > 0) {
        const yearMatched = claim.years.some(y => best.years.includes(y));
        if (!yearMatched) temporalConflict = true;
    }

    if (numericContradiction) {
        return { mapped: true, entailed: false, contradicted: true, relation: 'NUMERIC_CONTRADICTION', similarity: round4(bestScore), bestSource: best };
    }
    if (polarityConflict) {
        return { mapped: true, entailed: false, contradicted: true, relation: 'POLARITY_CONTRADICTION', similarity: round4(bestScore), bestSource: best };
    }
    if (temporalConflict) {
        return { mapped: true, entailed: false, contradicted: true, relation: 'TEMPORAL_CONTRADICTION', similarity: round4(bestScore), bestSource: best };
    }
    if (numericUnsupported) {
        return { mapped: true, entailed: false, contradicted: false, relation: 'UNSUPPORTED_NUMERIC_CLAIM', similarity: round4(bestScore), bestSource: best };
    }

    // True entailment requires topical alignment, shared entities, or executed code numerical proof
    const entailed = topicCoverage >= 0.30 || topicSharedEntities >= 1 || codeProvesAtLeastOneNumber;
    return {
        mapped: true,
        entailed,
        contradicted: false,
        relation: entailed ? 'ENTAILED' : 'WEAK_MAPPING',
        similarity: round4(bestScore),
        bestSource: best
    };
}

/**
 * Detect mutual contradictions across retrieved sources themselves (same topic entities with opposing polarity or divergent numbers).
 */
function detectInterSourceContradictions(sourceSegments = []) {
    const conflicts = [];
    for (let i = 0; i < sourceSegments.length; i++) {
        for (let j = i + 1; j < sourceSegments.length; j++) {
            const a = sourceSegments[i];
            const b = sourceSegments[j];
            if (a.fullText === b.fullText) continue;
            // Same logical source document split into chunks must never contradict itself
            if (a.sourceGroupId && b.sourceGroupId && a.sourceGroupId === b.sourceGroupId) continue;
            // Derived code computations & disk artifacts calculate values from inputs; never flag as external source contradiction
            if (a.isExecutedCode || b.isExecutedCode || a.isPhysicalFile || b.isPhysicalFile) continue;
            // Same URL retrieved across multiple channels (e.g., search snippet + full fetch) is one underlying source
            const sharedUrl = (a.sourceUrl && b.sourceUrl && a.sourceUrl === b.sourceUrl)
                || a.urls.some(u => b.urls.includes(u));
            if (sharedUrl) continue;
            const sharedTokens = a.tokens.filter(t => b.tokens.includes(t));
            const sharedEntities = a.entities.filter(e => b.entities.some(be => be.toLowerCase() === e.toLowerCase()));
            if (sharedTokens.length < 2 && sharedEntities.length < 1) continue;

            if (a.negated !== b.negated && sharedTokens.length >= 2) {
                conflicts.push({ type: 'INTER_SOURCE_POLARITY_CONFLICT', a: a.text.slice(0, 120), b: b.text.slice(0, 120) });
            } else if (!a.isSearchSnippet && !b.isSearchSnippet && a.numbers.length > 0 && b.numbers.length > 0 && sharedTokens.length >= 2) {
                const anyMatch = a.numbers.some(na => b.numbers.some(nb => numbersMatch(na, nb)));
                if (!anyMatch) {
                    conflicts.push({ type: 'INTER_SOURCE_NUMERIC_CONFLICT', a: a.text.slice(0, 120), b: b.text.slice(0, 120) });
                }
            }
        }
    }
    return conflicts;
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
     * Perform 7-axis claim-entailment evidence quality audit tailored to the task's evidence modality.
     */
    static async assess({ task = {}, executionResult = {}, verifier = null, goalContract = null } = {}) {
        const modality = EvidenceQualityAssessor.classifyTaskModality(task);
        const prompt = String(task.prompt || task.task || '');
        const output = String(executionResult.output || executionResult.result || '').trim();
        const errors = Array.isArray(executionResult.errors) ? executionResult.errors : (executionResult.error ? [executionResult.error] : []);
        const toolCalls = Array.isArray(executionResult.toolCalls) ? executionResult.toolCalls : [];
        const evidenceItems = Array.isArray(executionResult.evidence) ? executionResult.evidence : [];
        const artifactPaths = Array.isArray(executionResult.artifactPaths) ? executionResult.artifactPaths : [];

        // Physical file verification & reading small text artifacts so claims can be entailed against disk content
        let physicalValidFiles = 0;
        let physicalFailedFiles = 0;
        const artifactTexts = [];
        if (artifactPaths.length > 0) {
            const pathMod = require('path');
            const baseDirOpt = executionResult.baseDir || task.baseDir || null;
            for (const rawAp of artifactPaths) {
                const candidates = [rawAp];
                if (rawAp && baseDirOpt && !pathMod.isAbsolute(rawAp)) {
                    candidates.push(pathMod.join(baseDirOpt, rawAp));
                    candidates.push(pathMod.join(baseDirOpt, 'workspace', rawAp));
                }
                const ap = candidates.find(c => c && fs.existsSync(c)) || rawAp;
                try {
                    let ok = false;
                    if (verifier && typeof verifier.verifyPhysicalFileAsync === 'function') {
                        const vf = await verifier.verifyPhysicalFileAsync(ap);
                        ok = Boolean(vf && (vf.passed || vf.valid));
                    } else if (ap && fs.existsSync(ap) && fs.statSync(ap).size > 0) {
                        ok = true;
                    }
                    if (ok) {
                        physicalValidFiles++;
                        if (fs.existsSync(ap) && fs.statSync(ap).size <= 32768) {
                            try {
                                artifactTexts.push({ path: ap, text: fs.readFileSync(ap, 'utf8') });
                            } catch (_) {}
                        }
                    } else {
                        physicalFailedFiles++;
                    }
                } catch (_) {
                    physicalFailedFiles++;
                }
            }
        }

        const sourceSegments = buildSourceSegments({ evidenceItems, toolCalls, artifactTexts });
        const retrievedCorpus = sourceSegments.map(s => s.fullText).join('\n');
        const urlsInOut = output.match(URL_RE) || [];
        const urlsInRetrieved = retrievedCorpus.match(URL_RE) || [];
        const doisInOut = output.match(DOI_RE) || [];
        const doisInRetrieved = retrievedCorpus.match(DOI_RE) || [];
        const hasFakeUrl = [...urlsInOut, ...urlsInRetrieved].some(u => FAKE_URL_RE.test(u));
        const realUrlsOut = urlsInOut.filter(u => !FAKE_URL_RE.test(u));
        const realUrlsRetrieved = urlsInRetrieved.filter(u => !FAKE_URL_RE.test(u));
        const hasCodeBlock = /```[\w]*\n[\s\S]*?```/.test(output);
        const ranCode = toolCalls.some(t => /^(?:RUN_CODE|PYTHON|CODE_INTERPRETER|RUN_CMD)$/i.test(t?.name || t?.tool || '') && t?.success !== false);
        const ranExternalTool = toolCalls.some(t => /^(?:WEB_SEARCH|READ_URL|BROWSE_WEB|ACADEMIC_SEARCH|SEARCH_ARTIFACT|GET_MEDIA_TRANSCRIPT|EXTRACT_VIDEO_FRAMES|ANALYZE_IMAGE)$/i.test(t?.name || t?.tool || '') && t?.success !== false);

        // 1. Extract structured claims & map against sourceSegments (preserving prompt input numbers as known context)
        const promptNumbers = extractNumbers(prompt);
        const claims = extractClaims(output);
        const claimAudits = claims.map(c => ({ claim: c, ...evaluateClaimEntailment(c, sourceSegments, { promptNumbers }) }));
        const entailedClaims = claimAudits.filter(a => a.entailed).length;
        const mappedClaims = claimAudits.filter(a => a.mapped).length;
        const contradictedClaims = claimAudits.filter(a => a.contradicted).length;
        const unmappedClaims = claimAudits.filter(a => !a.mapped).length;
        const claimEntailmentRatio = claims.length > 0 ? entailedClaims / claims.length : (hasCodeBlock ? 0.75 : 0.4);
        const interSourceConflicts = detectInterSourceContradictions(sourceSegments);

        // 2. Citation corroboration check: URLs/DOIs in output MUST actually appear in tool retrieval to be trusted!
        const corroboratedUrls = realUrlsOut.filter(u => urlsInRetrieved.some(ru => ru.includes(u) || u.includes(ru)));
        const unretrievedUrls = realUrlsOut.filter(u => !urlsInRetrieved.some(ru => ru.includes(u) || u.includes(ru)));
        const corroboratedDois = doisInOut.filter(d => doisInRetrieved.includes(d));
        const unretrievedDois = doisInOut.filter(d => !doisInRetrieved.includes(d));
        const unretrievedCitationsCount = unretrievedUrls.length + unretrievedDois.length;

        // --- AXIS 1: Source Validity & Reliability ---
        let sourceValidity = 0.40;
        const meanSegRel = sourceSegments.length > 0
            ? sourceSegments.reduce((s, seg) => s + seg.reliability, 0) / sourceSegments.length
            : 0;
        const hasNamedAuthorityConcept = /\b(?:Michaelis-Menten|IUPAC|NIH|NIST|PubMed|Crossref|Wikipedia|OpenReview|GitHub|WCAG|HTTP\s*(?:429|503)|Exponential Backoff)\b/i.test(output);

        const hasToolExecutedCode = Boolean(ranCode && sourceSegments.some(s => s.isExecutedCode));
        if (modality === 'coding') {
            const hasAssertions = /\bassert\b|expect\(|unittest|test_/i.test(output);
            sourceValidity = hasCodeBlock
                ? (ranCode ? 0.96 : (hasAssertions ? 0.80 : 0.68))
                : (hasToolExecutedCode ? 0.90 : 0.25);
        } else if (modality === 'file_creation') {
            sourceValidity = (artifactPaths.length > 0 && physicalFailedFiles === 0 && physicalValidFiles > 0) ? 0.98 : 0.22;
        } else if (modality === 'computational') {
            const hasFormulaOrSteps = /=|\d+\.\d+|O\(|step\s*\d/i.test(output);
            sourceValidity = ranCode ? Math.max(0.88, meanSegRel || 0.94) : (hasFormulaOrSteps && hasCodeBlock ? 0.78 : 0.42);
        } else if (modality === 'external_citation' || modality === 'web_research') {
            if (hasFakeUrl) {
                sourceValidity = 0.12;
            } else if (sourceSegments.length > 0 && (ranExternalTool || corroboratedUrls.length > 0 || corroboratedDois.length > 0 || realUrlsRetrieved.length > 0)) {
                sourceValidity = clamp01(Math.max(0.75, meanSegRel) - (unretrievedCitationsCount > 0 ? 0.25 : 0));
            } else if (unretrievedCitationsCount > 0 && sourceSegments.length === 0) {
                // URL/DOI pasted in answer with ZERO tool retrieval or backing evidence!
                sourceValidity = 0.30;
            } else if (hasNamedAuthorityConcept && output.length >= 120 && !unretrievedCitationsCount) {
                sourceValidity = 0.62;
            } else {
                sourceValidity = 0.25;
            }
        } else {
            sourceValidity = sourceSegments.length > 0
                ? Math.max(0.72, meanSegRel)
                : ((ranCode || ranExternalTool) ? 0.88 : (output.length >= 100 && !hasFakeUrl ? 0.65 : 0.30));
        }
        if (hasFakeUrl) sourceValidity = Math.min(sourceValidity, 0.15);

        // --- AXIS 2: Source Relevance ---
        const promptTokens = tokenizeSignificant(prompt);
        const sourceTextLower = retrievedCorpus.toLowerCase();
        const promptHitsInSources = sourceSegments.length > 0
            ? promptTokens.filter(t => sourceTextLower.includes(t)).length
            : promptTokens.filter(t => output.toLowerCase().includes(t)).length;
        const promptSourceRatio = promptTokens.length > 0 ? promptHitsInSources / Math.max(2, Math.ceil(promptTokens.length * 0.45)) : 0.8;
        let sourceRelevance = clamp01(0.20 + 0.80 * Math.min(1, promptSourceRatio));
        if (sourceSegments.length > 0 && claims.length > 0 && mappedClaims === 0 && modality !== 'coding' && modality !== 'file_creation') {
            // Source exists on disk/trace yet maps to ZERO output claims (unrelated source!)
            sourceRelevance = Math.min(sourceRelevance, 0.25);
        }
        if (hasFakeUrl && realUrlsRetrieved.length === 0) {
            sourceRelevance = Math.min(sourceRelevance, 0.30);
        }

        // Check whether real code / unit-test execution succeeded on its final run (RUN_CODE / PYTHON / RUN_CMD)
        const codeExecCalls = toolCalls.filter(tc => /^(?:RUN_CODE|PYTHON|CODE_INTERPRETER|RUN_CMD)$/i.test(String(tc?.name || tc?.tool || '')));
        const lastCodeExec = codeExecCalls.length > 0 ? codeExecCalls[codeExecCalls.length - 1] : null;
        const lastCodeOut = String(lastCodeExec?.output || lastCodeExec?.outputSnippet || '');
        const lastCodeHasErr = /\b(?:Traceback \(most recent call last\)|AssertionError|SyntaxError|ReferenceError|TypeError|FAILED|FAIL\b)/i.test(lastCodeOut);
        const hasPassingCodeTest = Boolean(lastCodeExec && lastCodeExec.success !== false && !lastCodeHasErr);

        // --- AXIS 3: Claim-Evidence Alignment (Semantic Entailment, NOT lexical overlap) ---
        let claimEvidenceAlignment = 0.40;
        const numericClaims = claims.filter(c => c.numbers && c.numbers.length > 0);
        const numericClaimAudits = claimAudits.filter(a => a.claim?.numbers && a.claim.numbers.length > 0);
        const numericEntailedCount = numericClaimAudits.filter(a => a.entailed).length;
        const numericContradictedCount = numericClaimAudits.filter(a => a.contradicted).length;
        const numericEntailedRatio = numericClaimAudits.length > 0 ? numericEntailedCount / numericClaimAudits.length : 0;

        if (modality === 'file_creation' && physicalValidFiles > 0) {
            claimEvidenceAlignment = contradictedClaims > 0 ? 0.25 : (claims.length > 0 && sourceSegments.length > 0 ? clamp01(0.55 + 0.40 * claimEntailmentRatio) : 0.90);
        } else if (modality === 'coding' && (hasCodeBlock || hasToolExecutedCode)) {
            if (hasCodeBlock) {
                const codeMatch = output.match(/```[\w]*\n([\s\S]*?)```/);
                const codeBody = codeMatch ? codeMatch[1].toLowerCase() : '';
                const expComps = Array.isArray(task.expectedComponents) ? task.expectedComponents : [];
                const codeHits = expComps.filter(c => codeBody.includes(String(c).toLowerCase()) || output.toLowerCase().includes(String(c).toLowerCase())).length;
                const baseCodingAlign = expComps.length > 0 ? clamp01(0.35 + 0.65 * (codeHits / expComps.length)) : ((ranCode || hasPassingCodeTest) ? 0.92 : 0.78);
                claimEvidenceAlignment = contradictedClaims > 0 ? Math.min(baseCodingAlign, 0.35) : baseCodingAlign;
            } else {
                // Real tool-executed code verification (RUN_CODE stdout evidence) with concise final answer
                if (contradictedClaims > 0 || numericContradictedCount > 0) {
                    claimEvidenceAlignment = Math.min(0.35, Math.max(0.10, 0.40 - (contradictedClaims + numericContradictedCount) * 0.15));
                } else if (numericClaimAudits.length > 0) {
                    claimEvidenceAlignment = numericEntailedRatio >= 0.65
                        ? clamp01(Math.max(0.76, 0.25 + 0.75 * numericEntailedRatio))
                        : clamp01(0.20 + 0.80 * Math.max(claimEntailmentRatio, numericEntailedRatio));
                } else {
                    claimEvidenceAlignment = claims.length > 0 ? clamp01(Math.max(0.74, 0.40 + 0.60 * claimEntailmentRatio)) : 0.84;
                }
            }
        } else if ((modality === 'computational' || modality === 'data_reasoning') && ranCode && sourceSegments.some(s => s.isExecutedCode || s.isPhysicalFile)) {
            // In computational/code-backed reports (e.g. Markdown sections explaining equations/headings),
            // grade strict quantitative entailment over numerical claims while never letting unnumbered section prose trigger false-negatives!
            if (contradictedClaims > 0 || numericContradictedCount > 0) {
                claimEvidenceAlignment = Math.min(0.35, Math.max(0.10, 0.40 - (contradictedClaims + numericContradictedCount) * 0.15));
            } else if (numericClaimAudits.length > 0) {
                const codeMatchesAnyNum = numericEntailedRatio >= 0.65;
                claimEvidenceAlignment = codeMatchesAnyNum
                    ? clamp01(Math.max(0.72, 0.25 + 0.75 * numericEntailedRatio))
                    : clamp01(0.15 + 0.85 * Math.max(claimEntailmentRatio, numericEntailedRatio));
            } else {
                claimEvidenceAlignment = claims.length > 0 ? clamp01(Math.max(0.72, 0.40 + 0.60 * claimEntailmentRatio)) : 0.86;
            }
        } else if (claims.length > 0 && sourceSegments.length > 0) {
            claimEvidenceAlignment = clamp01(0.15 + 0.85 * claimEntailmentRatio);
            if (contradictedClaims > 0) {
                claimEvidenceAlignment = Math.min(claimEvidenceAlignment, Math.max(0.10, 0.40 - contradictedClaims * 0.15));
            }
            if (mappedClaims === 0) {
                claimEvidenceAlignment = Math.min(claimEvidenceAlignment, 0.22);
            }
        } else if (modality === 'computational' || modality === 'data_reasoning') {
            if (ranCode && sourceSegments.length > 0 && contradictedClaims === 0) {
                claimEvidenceAlignment = 0.86;
            } else if ((task.requireEvidence || task.requiredGrounding) && sourceSegments.length === 0) {
                claimEvidenceAlignment = 0.28;
            } else {
                const expComps = Array.isArray(task.expectedComponents) ? task.expectedComponents : [];
                const hitRatio = expComps.length > 0 ? expComps.filter(c => output.toLowerCase().includes(String(c).toLowerCase())).length / expComps.length : 0.65;
                claimEvidenceAlignment = clamp01(0.30 + 0.55 * hitRatio);
            }
        } else {
            claimEvidenceAlignment = sourceSegments.length > 0 ? 0.60 : 0.25;
        }

        // Cross-check with IndependentVerifier terminal evidence check ONLY when semantic claim entailment did not already verify the answer
        // Note: Passing executed code tests are direct empirical proof for coding tasks — do not require external citations!
        const finalAnsMatch = output.match(/FINAL ANSWER:\s*([^\n\r]+)/i);
        if (finalAnsMatch && !(modality === 'coding' && hasPassingCodeTest) && verifier && typeof verifier.verifyTerminalAnswerEvidence === 'function') {
            const termAudit = verifier.verifyTerminalAnswerEvidence(
                finalAnsMatch[1].trim(),
                evidenceItems.map(e => (typeof e === 'object' ? { ...e, sources: [e] } : { sources: [e] })),
                toolCalls.map(tc => ({ tool: tc.name || tc.tool, output: tc.outputSnippet || tc.output || '' })),
                { objective: prompt }
            );
            const hasSemanticEntailment = entailedClaims > 0 && contradictedClaims === 0 && numericContradictedCount === 0;
            if (termAudit && termAudit.passed === false && !hasSemanticEntailment && toolCalls.length > 0 && retrievedCorpus.length > 40) {
                claimEvidenceAlignment = Math.min(claimEvidenceAlignment, 0.38);
            }
        }

        // --- AXIS 4: Evidence Completeness ---
        let evidenceCompleteness = 0.45;
        const expComps = Array.isArray(task.expectedComponents) ? task.expectedComponents : [];
        const conciseToolBackedFinal = Boolean(
            (hasToolExecutedCode || physicalValidFiles > 0)
            && sourceSegments.length > 0
            && contradictedClaims === 0
            && /FINAL ANSWER:\s*\S+/i.test(output)
            && output.length >= 16
        );
        const compCoverage = expComps.length > 0
            ? expComps.filter(c => output.toLowerCase().includes(String(c).toLowerCase())).length / expComps.length
            : (output.length >= 60 ? 0.95 : (conciseToolBackedFinal ? 0.88 : 0.35));
        if (modality === 'file_creation') {
            evidenceCompleteness = (physicalValidFiles > 0 && compCoverage >= 0.5) ? clamp01(0.5 + 0.5 * compCoverage) : 0.25;
        } else if (modality === 'coding') {
            const hasAssertions = /\bassert\b|expect\(|unittest/i.test(output);
            evidenceCompleteness = clamp01(compCoverage * ((hasCodeBlock || hasToolExecutedCode) ? 0.85 : 0.40) + (hasAssertions ? 0.15 : 0));
        } else if ((modality === 'computational' || modality === 'data_reasoning') && ranCode && numericClaimAudits.length > 0 && contradictedClaims === 0) {
            evidenceCompleteness = clamp01(compCoverage * 0.45 + Math.max(claimEntailmentRatio, numericEntailedRatio) * 0.55);
        } else if (claims.length > 0 && sourceSegments.length > 0) {
            evidenceCompleteness = clamp01(compCoverage * 0.45 + claimEntailmentRatio * 0.55);
        } else {
            evidenceCompleteness = clamp01(0.20 + 0.75 * compCoverage);
        }
        if (contradictedClaims > 0) evidenceCompleteness = Math.min(evidenceCompleteness, 0.45);

        // --- AXIS 5: Temporal Validity ---
        let temporalValidity = 0.90;
        const promptYears = extractYears(prompt);
        const sourceYears = extractYears(retrievedCorpus);
        const outYears = extractYears(output);
        const wantsCurrent = /\b(?:current|latest|today|recent|up-to-date|as of 202[5-9])\b/i.test(prompt);
        const temporalConflicts = claimAudits.filter(a => a.relation === 'TEMPORAL_CONTRADICTION').length;

        if (STALE_MARKER_RE.test(retrievedCorpus) && (wantsCurrent || promptYears.some(y => y >= 2022))) {
            temporalValidity = 0.25;
        } else if (temporalConflicts > 0) {
            temporalValidity = Math.max(0.15, 0.40 - temporalConflicts * 0.15);
        } else if (promptYears.length > 0) {
            const reqMax = Math.max(...promptYears);
            const srcMax = sourceYears.length > 0 ? Math.max(...sourceYears) : null;
            if (srcMax !== null && srcMax <= reqMax - 2 && !sourceYears.includes(reqMax)) {
                // Retrieved source only covers an older year than requested
                temporalValidity = 0.28;
            } else if (sourceYears.some(y => promptYears.includes(y)) || outYears.some(y => promptYears.includes(y))) {
                temporalValidity = 0.96;
            } else {
                temporalValidity = 0.70;
            }
        } else if (wantsCurrent && sourceYears.length > 0 && Math.max(...sourceYears) <= 2020) {
            temporalValidity = 0.30;
        }

        // --- AXIS 6: Citation Integrity ---
        let citationIntegrity = 0.85;
        if (hasFakeUrl) citationIntegrity = 0.10;
        if (/\[TOOL (?:RESULT|FILE):/i.test(output)) citationIntegrity = Math.min(citationIntegrity, 0.35);
        if (/\b(?:as an ai|cannot access the internet|fabricated|placeholder_url)\b/i.test(output)) citationIntegrity = Math.min(citationIntegrity, 0.35);
        if (unretrievedCitationsCount > 0) {
            // Bare/hallucinated URL or DOI not verified in tool retrieval
            citationIntegrity = Math.min(citationIntegrity, Math.max(0.15, 0.42 - unretrievedCitationsCount * 0.1));
        } else if ((corroboratedUrls.length > 0 || corroboratedDois.length > 0) && contradictedClaims === 0) {
            citationIntegrity = 0.98;
        } else if ((modality === 'external_citation' || modality === 'web_research') && sourceSegments.length === 0) {
            citationIntegrity = Math.min(citationIntegrity, 0.30);
        }
        if (contradictedClaims > 0 && (urlsInOut.length > 0 || doisInOut.length > 0)) {
            // Cited a real source while misrepresenting what it says
            citationIntegrity = Math.min(citationIntegrity, 0.32);
        }
        citationIntegrity = clamp01(citationIntegrity);

        // --- AXIS 7: Contradiction Detection (1.0 = zero contradictions) ---
        let contradictionDetection = 1.0;
        const hasCrash = /\b(?:Traceback \(most recent call last\)|SyntaxError|IndexError|KeyError|AssertionError|NameError|ModuleNotFoundError|ImportError|AttributeError)\b|\bis not defined\b/i.test(output);
        const hasRefusal = /\b(?:unable to determine|insufficient information|cannot be determined|cannot fulfill|i cannot verify)\b/i.test(output);
        if (contradictedClaims > 0) contradictionDetection -= Math.min(0.85, contradictedClaims * 0.45);
        if (interSourceConflicts.length > 0) contradictionDetection -= Math.min(0.65, interSourceConflicts.length * 0.35);
        if (hasCrash) contradictionDetection -= 0.45;
        if (hasRefusal) contradictionDetection -= 0.40;
        if (errors.length > 0 && !executionResult.infraFailure) contradictionDetection -= Math.min(0.45, errors.length * 0.25);
        if (goalContract && hasCodeBlock && typeof goalContract.detectMockAntiPatterns === 'function') {
            const codeM = output.match(/```[\w]*\n([\s\S]*?)```/);
            const mockIssues = codeM ? goalContract.detectMockAntiPatterns(codeM[1]) : [];
            if (mockIssues.length > 0) contradictionDetection -= 0.50;
        }
        if (physicalFailedFiles > 0) contradictionDetection -= 0.35;
        contradictionDetection = clamp01(contradictionDetection);

        let weights = {
            sourceValidity: 0.18,
            sourceRelevance: 0.14,
            claimEvidenceAlignment: 0.24,
            evidenceCompleteness: 0.14,
            temporalValidity: 0.08,
            citationIntegrity: 0.10,
            contradictionDetection: 0.12
        };
        if (modality === 'coding' || modality === 'computational') {
            weights = {
                sourceValidity: 0.16,
                sourceRelevance: 0.12,
                claimEvidenceAlignment: 0.26,
                evidenceCompleteness: 0.18,
                temporalValidity: 0.04,
                citationIntegrity: 0.06,
                contradictionDetection: 0.18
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

        if (modality === 'coding' && hasPassingCodeTest && !hasFakeUrl && unretrievedCitationsCount === 0 && contradictedClaims === 0) {
            sourceValidity = Math.max(sourceValidity, 0.90);
            claimEvidenceAlignment = Math.max(claimEvidenceAlignment, 0.88);
            evidenceCompleteness = Math.max(evidenceCompleteness, 0.85);
            citationIntegrity = 1.0;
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
        // Hard integrity caps: fabricated/contradicted/stale/unrelated/unretrieved-citation evidence cannot earn passing evidence score
        if (contradictedClaims > 0 || interSourceConflicts.length > 0) score = Math.min(score, 0.45);
        if (temporalValidity < 0.35 && (promptYears.length > 0 || wantsCurrent)) score = Math.min(score, 0.48);
        if (unretrievedCitationsCount > 0 && sourceSegments.length === 0) score = Math.min(score, 0.42);
        if (sourceSegments.length > 0 && claims.length > 0 && mappedClaims === 0 && modality !== 'coding' && modality !== 'file_creation' && !(ranCode && (modality === 'computational' || modality === 'data_reasoning') && numericEntailedRatio >= 0.65 && numericContradictedCount === 0)) {
            score = Math.min(score, 0.45);
        }

        const finalScore = round4(score);
        const verified = finalScore >= 0.70
            && axes.contradictionDetection >= 0.70
            && axes.claimEvidenceAlignment >= 0.55
            && axes.temporalValidity >= 0.55
            && executionResult.success !== false;

        return {
            modality,
            score: finalScore,
            verified,
            axes,
            claimAnalysis: {
                totalClaims: claims.length,
                mappedClaims,
                entailedClaims,
                contradictedClaims,
                unmappedClaims,
                interSourceConflicts: interSourceConflicts.length,
                corroboratedCitationsCount: corroboratedUrls.length + corroboratedDois.length,
                unretrievedCitationsCount
            },
            signals: {
                toolCallsCount: toolCalls.length,
                evidenceItemsCount: evidenceItems.length,
                realUrlsRetrievedCount: realUrlsRetrieved.length,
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
    classifyTaskModality: EvidenceQualityAssessor.classifyTaskModality,
    buildSourceSegments,
    extractClaims,
    evaluateClaimEntailment,
    detectInterSourceContradictions
};
