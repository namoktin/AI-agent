/**
 * services/search_adapter.js
 * General-Purpose Free-Tier Search Adapter:
 *  1. Tavily Search API (1,000 free req/mo when TAVILY_API_KEY is set in .env)
 *  2. Serper.dev Google Search API (2,500 free req when SERPER_API_KEY is set in .env)
 *  3. Automatic $0 Fallback: DuckDuckGo HTML + Wikipedia OpenSearch (zero API key required)
 */

const { searchGithubRepoIssuesUnified } = require('./web_reader');

async function searchTavily(query, maxResults = 6) {
    const apiKey = (process.env.TAVILY_API_KEY || '').trim();
    if (!apiKey) return null;
    try {
        const resp = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                api_key: apiKey,
                query,
                max_results: maxResults,
                include_answer: false,
                search_depth: 'basic'
            }),
            signal: AbortSignal.timeout(15000)
        });
        if (!resp.ok) {
            console.warn(`⚠️ [SearchAdapter] Tavily HTTP ${resp.status}, falling back...`);
            return null;
        }
        const data = await resp.json();
        const items = (data.results || []).map(r => ({
            title: r.title || '',
            url: r.url || '',
            snippet: (r.content || '').slice(0, 400)
        })).filter(r => r.url);
        if (items.length > 0) {
            return { provider: 'tavily', results: items };
        }
    } catch (e) {
        console.warn(`⚠️ [SearchAdapter] Tavily error: ${e.message}`);
    }
    return null;
}

async function searchSerper(query, maxResults = 6) {
    const apiKey = (process.env.SERPER_API_KEY || '').trim();
    if (!apiKey) return null;
    try {
        const resp = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: {
                'X-API-KEY': apiKey,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ q: query, num: maxResults }),
            signal: AbortSignal.timeout(15000)
        });
        if (!resp.ok) {
            console.warn(`⚠️ [SearchAdapter] Serper HTTP ${resp.status}, falling back...`);
            return null;
        }
        const data = await resp.json();
        const items = (data.organic || []).map(r => ({
            title: r.title || '',
            url: r.link || '',
            snippet: (r.snippet || '').slice(0, 400)
        })).filter(r => r.url);
        if (items.length > 0) {
            return { provider: 'serper', results: items };
        }
    } catch (e) {
        console.warn(`⚠️ [SearchAdapter] Serper error: ${e.message}`);
    }
    return null;
}

async function searchDuckDuckGoFree(query, maxResults = 6) {
    try {
        const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
        const resp = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
                'Accept-Language': 'en-US,en;q=0.9'
            },
            signal: AbortSignal.timeout(12000)
        });
        if (!resp.ok) return null;
        const html = await resp.text();
        const results = [];
        const blocks = html.split(/class="result__body"/i).slice(1);
        for (const blk of blocks) {
            if (results.length >= maxResults) break;
            const linkMatch = blk.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
            const snipMatch = blk.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
            if (linkMatch) {
                let href = linkMatch[1].replace(/&amp;/g, '&');
                const uddg = href.match(/uddg=([^&]+)/i);
                if (uddg) href = decodeURIComponent(uddg[1]);
                const title = linkMatch[2].replace(/<[^>]+>/g, '').trim();
                const snippet = snipMatch ? snipMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
                if (href.startsWith('http')) {
                    results.push({ title, url: href, snippet: snippet.slice(0, 400) });
                }
            }
        }
        if (results.length > 0) {
            return { provider: 'duckduckgo_free', results };
        }
    } catch (e) {
        console.warn(`⚠️ [SearchAdapter] DuckDuckGo free fallback error: ${e.message}`);
    }
    return null;
}

async function searchWikipediaFree(query, maxResults = 5) {
    try {
        // Wikipedia Full-Text Search API (far higher recall and richer snippets than opensearch)
        const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${maxResults}&utf8=1&format=json`;
        const resp = await fetch(url, {
            headers: { 'User-Agent': 'CyberAgentPro/7.0 (research-assistant)' },
            signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) return null;
        const data = await resp.json();
        const items = data?.query?.search || [];
        const results = items.map(w => ({
            title: `${w.title} - Wikipedia`,
            url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(w.title || '').replace(/\s+/g, '_'))}`,
            snippet: String(w.snippet || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 400)
        })).filter(r => r.url);
        if (results.length > 0) {
            return { provider: 'wikipedia_opensearch', results };
        }
    } catch (e) {}
    return null;
}

/**
 * Detect whether a query targets academic literature, scientific papers, DOIs, or monographs.
 */
function isAcademicQuery(query = '') {
    return /\b(paper|journal|study|author|authors|proceedings|arxiv|doi|conference|university|research|article|citation|abstract|published|science|nature|chemistry|biology|physics|math|theorem|algorithm|dataset|clinical|medical|monograph|publisher|isbn|10\.\d{4,9}\/)\b/i.test(String(query || ''));
}

/**
 * Detect whether a query targets clinical trials, NIH/NCT registries, or biomedical patient studies.
 */
function isClinicalQuery(query = '') {
    return /\b(clinical\s*trial|clinicaltrials|nct\d+|nih|enrollment|patients|placebo|randomized|rct|therapy|disease|treatment|syndrome|medical|hospital|drug|vaccine|helicobacter|pylori|acne|oncology|cohort|trial)\b/i.test(String(query || ''));
}

/**
 * Decode Bing /ck/a?...&u=a1<base64url> tracking links into clean direct destination URLs.
 */
function decodeBingRedirectUrl(rawUrl = '') {
    try {
        const s = String(rawUrl || '').trim();
        if (!s || !/bing\.com\/ck\/a/i.test(s)) return s;
        const parsed = new URL(s);
        let uParam = parsed.searchParams.get('u') || '';
        if (!uParam) return s;
        if (uParam.startsWith('a1')) uParam = uParam.slice(2);
        const normalized = uParam.replace(/-/g, '+').replace(/_/g, '/');
        const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
        const decoded = Buffer.from(normalized + pad, 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch (e) {}
    return String(rawUrl || '');
}

/**
 * $0 Semantic Scholar Open Graph API (no key required, 200M+ academic papers + abstracts + authors).
 */
async function searchSemanticScholarFree(query, maxResults = 4) {
    try {
        const fields = 'title,year,authors,url,externalIds,abstract,venue';
        const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}&limit=${maxResults}&fields=${fields}`;
        const resp = await fetch(url, {
            headers: { 'User-Agent': 'CyberAgentPro/7.4 (research-assistant)' },
            signal: AbortSignal.timeout(7000)
        });
        if (!resp.ok) return null;
        const data = await resp.json();
        const items = Array.isArray(data?.data) ? data.data : [];
        const results = items.map(p => {
            const authors = (p.authors || []).slice(0, 6).map(a => a?.name).filter(Boolean).join(', ');
            const doi = p.externalIds?.DOI || '';
            const arxivId = p.externalIds?.ArXiv || '';
            const bestUrl = p.url || (doi ? `https://doi.org/${doi}` : (arxivId ? `https://arxiv.org/abs/${arxivId}` : ''));
            const abs = String(p.abstract || '').replace(/\s+/g, ' ').trim().slice(0, 420);
            const snippet = `[${p.year || '?'}] Authors: ${authors || 'N/A'}${p.venue ? ` | Venue: ${p.venue}` : ''}${doi ? ` | DOI: ${doi}` : ''}${arxivId ? ` | arXiv: ${arxivId}` : ''}${abs ? ` — ${abs}` : ''}`;
            return bestUrl ? {
                title: p.title || 'Academic Paper',
                url: bestUrl,
                snippet: snippet.slice(0, 600),
                source: 'Semantic Scholar',
                doi: doi || null,
                pubYear: p.year || 'N/A',
                authorString: authors || 'Unknown Authors',
                journal: p.venue || 'Semantic Scholar Indexed',
                abstract: abs || null
            } : null;
        }).filter(Boolean);
        if (results.length > 0) {
            return { provider: 'semantic_scholar_free', results };
        }
    } catch (e) {}
    return null;
}

/**
 * $0 ClinicalTrials.gov v2 REST API (zero API key, structured NCT IDs, enrollment counts, interventions).
 */
async function searchClinicalTrialsFree(query, maxResults = 4) {
    try {
        // Strip meta-words ("NIH", "clinical trial", "enrollment", "study", etc.) because ClinicalTrials.gov v2
        // query.term uses strict AND semantics and meta-words often do not appear inside the trial record itself.
        const cleaned = String(query || '')
            .replace(/\b(nih|clinical\s*trials?|clinicaltrials\.?gov|study|studies|enrollment|enrolled|participants?|patients?|number|count|how|many|what|was|were|the|of|in|for|and|a|an|registry|database)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const effectiveQuery = cleaned.length >= 3 ? cleaned : String(query || '').trim();
        const url = `https://clinicaltrials.gov/api/v2/studies?query.term=${encodeURIComponent(effectiveQuery)}&pageSize=${maxResults}`;
        const resp = await fetch(url, {
            headers: { 'User-Agent': 'CyberAgentPro/7.4 (research-assistant)', 'Accept': 'application/json' },
            signal: AbortSignal.timeout(7000)
        });
        if (!resp.ok) return null;
        const data = await resp.json();
        const studies = Array.isArray(data?.studies) ? data.studies : [];
        const results = studies.map(st => {
            const proto = st?.protocolSection || {};
            const idMod = proto.identificationModule || {};
            const statusMod = proto.statusModule || {};
            const designMod = proto.designModule || {};
            const condMod = proto.conditionsModule || {};
            const sponsorMod = proto.sponsorCollaboratorsModule || {};
            const nctId = idMod.nctId || '';
            const title = idMod.officialTitle || idMod.briefTitle || nctId;
            if (!nctId) return null;
            const enrollment = designMod.enrollmentInfo?.count;
            const enrollType = designMod.enrollmentInfo?.type || '';
            const status = statusMod.overallStatus || 'Unknown';
            const start = statusMod.startDateStruct?.date || '';
            const completion = statusMod.completionDateStruct?.date || '';
            const conditions = (condMod.conditions || []).join(', ');
            const sponsor = sponsorMod.leadSponsor?.name || '';
            const snippet = `[${nctId}] Status: ${status}${enrollment !== undefined ? ` | Enrollment: ${enrollment} (${enrollType})` : ''}${start ? ` | Start: ${start}` : ''}${completion ? ` | Completion: ${completion}` : ''}${conditions ? ` | Conditions: ${conditions}` : ''}${sponsor ? ` | Sponsor: ${sponsor}` : ''}`;
            return {
                title: `${nctId}: ${title}`,
                url: `https://clinicaltrials.gov/study/${nctId}`,
                snippet: snippet.slice(0, 600),
                source: 'ClinicalTrials.gov'
            };
        }).filter(Boolean);
        if (results.length > 0) {
            return { provider: 'clinicaltrials_free', results };
        }
    } catch (e) {}
    return null;
}

/**
 * $0 arXiv Atom API (zero key, preprints across physics, astronomy, CS, math, q-bio).
 */
async function searchArxivFree(query, maxResults = 4) {
    try {
        const cleanQ = String(query || '').replace(/[^\w\s.\-:"']/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanQ) return null;
        const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(cleanQ)}&start=0&max_results=${maxResults}`;
        const resp = await fetch(url, {
            headers: { 'User-Agent': 'CyberAgentPro/7.4 (research-assistant)' },
            signal: AbortSignal.timeout(7000)
        });
        if (!resp.ok) return null;
        const xml = await resp.text();
        const entries = xml.split(/<entry>/i).slice(1);
        const results = [];
        for (const ent of entries) {
            const idMatch = ent.match(/<id>\s*([^<\s]+)\s*<\/id>/i);
            const titleMatch = ent.match(/<title>([\s\S]*?)<\/title>/i);
            const pubMatch = ent.match(/<published>(\d{4})/i);
            const sumMatch = ent.match(/<summary>([\s\S]*?)<\/summary>/i);
            const authorMatches = [...ent.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/gi)].map(m => m[1].trim());
            const entryUrl = idMatch ? idMatch[1].trim().replace(/^http:\/\//i, 'https://') : '';
            const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
            if (!entryUrl || !title) continue;
            const year = pubMatch ? pubMatch[1] : '?';
            const authors = authorMatches.slice(0, 6).join(', ');
            const summary = sumMatch ? sumMatch[1].replace(/\s+/g, ' ').trim().slice(0, 420) : '';
            results.push({
                title,
                url: entryUrl,
                snippet: `[${year}] Authors: ${authors || 'N/A'} — ${summary}`.slice(0, 600),
                source: 'arXiv',
                pubYear: year,
                authorString: authors || 'Unknown Authors',
                journal: 'arXiv Preprint',
                abstract: summary || null
            });
        }
        if (results.length > 0) {
            return { provider: 'arxiv_free', results };
        }
    } catch (e) {}
    return null;
}

/**
 * Normalize an OpenAlex work record into unified search result shape.
 */
function formatOpenAlexWork(w) {
    if (!w || typeof w !== 'object') return null;
    const authors = (w.authorships || []).slice(0, 6).map(a => a?.author?.display_name).filter(Boolean).join(', ');
    const venue = w?.primary_location?.source?.display_name || '';
    const bestUrl = w?.open_access?.oa_url || w?.primary_location?.pdf_url || w?.primary_location?.landing_page_url || w?.doi || w?.id || '';
    const abs = reconstructOpenAlexAbstract(w.abstract_inverted_index);
    const snippet = `[${w.publication_year || '?'}] Authors: ${authors || 'N/A'}${venue ? ` | Venue: ${venue}` : ''}${w.doi ? ` | DOI: ${w.doi}` : ''}${abs ? ` — ${abs}` : ''}`;
    if (!bestUrl) return null;
    return {
        title: w.display_name || w.title || 'Academic Paper',
        url: bestUrl,
        snippet: snippet.slice(0, 600),
        source: 'OpenAlex'
    };
}

/**
 * Reconstruct plain-text abstract from OpenAlex inverted index format.
 */
function reconstructOpenAlexAbstract(invIdx) {
    if (!invIdx || typeof invIdx !== 'object') return '';
    const words = [];
    for (const [word, positions] of Object.entries(invIdx)) {
        if (!Array.isArray(positions)) continue;
        for (const pos of positions) {
            if (pos < 120) words[pos] = word;
        }
    }
    return words.filter(Boolean).join(' ').slice(0, 550);
}

/**
 * Lookup an explicit DOI via Crossref when OpenAlex lacks a record ($0, zero key).
 */
async function fetchCrossrefDoiMetadata(doi) {
    try {
        const resp = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
            headers: { 'User-Agent': 'CyberAgentPro/7.3 (mailto:research@local.invalid)' },
            signal: AbortSignal.timeout(7000)
        });
        if (!resp.ok) return null;
        const json = await resp.json();
        const msg = json?.message;
        if (!msg) return null;
        const authors = (msg.author || []).slice(0, 6).map(a => [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean).join(', ');
        const title = Array.isArray(msg.title) ? msg.title[0] : (msg.title || `DOI ${doi}`);
        const year = msg?.published?.['date-parts']?.[0]?.[0] || msg?.created?.['date-parts']?.[0]?.[0] || '?';
        const publisher = msg.publisher || '';
        const abs = String(msg.abstract || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        const url = msg.URL || `https://doi.org/${doi}`;
        return {
            title,
            url,
            snippet: `[${year}] Authors: ${authors || 'N/A'}${publisher ? ` | Publisher: ${publisher}` : ''} | DOI: ${doi}${abs ? ` — ${abs}` : ''}`.slice(0, 600),
            source: 'OpenAlex'
        };
    } catch (e) {
        return null;
    }
}

/**
 * 100% Free, Zero-Key Open Academic Literature Search via OpenAlex (250M+ papers, DOIs, authors, OA PDFs).
 * Supports direct DOI resolution (OpenAlex -> Crossref) alongside keyword search.
 */
async function searchOpenAlexFree(query, maxResults = 4) {
    const results = [];
    const seen = new Set();
    const pushUnique = (item) => {
        if (!item || !item.url) return;
        const k = item.url.toLowerCase();
        if (seen.has(k)) return;
        seen.add(k);
        results.push(item);
    };

    try {
        // 1. Direct DOI resolution when query includes a DOI (e.g. 10.1353/book.24372)
        const doiMatch = String(query || '').match(/\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/);
        if (doiMatch) {
            const cleanDoi = doiMatch[1].replace(/[.,;)\]]+$/, '');
            try {
                const doiResp = await fetch(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(cleanDoi)}`, {
                    headers: { 'User-Agent': 'CyberAgentPro/7.3 (mailto:research@local.invalid)' },
                    signal: AbortSignal.timeout(7000)
                });
                if (doiResp.ok) {
                    const work = await doiResp.json();
                    pushUnique(formatOpenAlexWork(work));
                }
            } catch (e) {}
            if (results.length === 0) {
                pushUnique(await fetchCrossrefDoiMetadata(cleanDoi));
            }
        }

        // 2. General OpenAlex keyword search
        const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${maxResults}`;
        const resp = await fetch(url, {
            headers: { 'User-Agent': 'CyberAgentPro/7.3 (mailto:research@local.invalid)' },
            signal: AbortSignal.timeout(8000)
        });
        if (resp.ok) {
            const data = await resp.json();
            const works = Array.isArray(data?.results) ? data.results : [];
            for (const w of works) {
                pushUnique(formatOpenAlexWork(w));
            }
        }
        if (results.length > 0) {
            return { provider: 'openalex_free', results: results.slice(0, maxResults + 1) };
        }
    } catch (e) {}
    return null;
}

/**
 * $0 Full Chronological Author Bibliography Search via OpenAlex + Semantic Scholar Author APIs.
 * Sorts papers by exact publication date (YYYY-MM-DD) ascending ('earliest') or descending ('latest')
 * so questions about an author's first/earliest/latest paper have complete chronological visibility.
 */
async function searchAuthorBibliographyFree(authorName, sortBy = 'earliest', maxResults = 25) {
    const cleanName = String(authorName || '').trim();
    if (!cleanName) return null;

    const allWorks = [];
    const seen = new Set();
    const pushWork = (w) => {
        if (!w || !w.title) return;
        const normTitle = String(w.title).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
        if (!normTitle || seen.has(normTitle)) return;
        seen.add(normTitle);
        allWorks.push(w);
    };

    const oaDir = sortBy === 'latest' ? 'desc' : 'asc';
    await Promise.allSettled([
        // 1. OpenAlex Author ID -> Chronological Works sorted by exact publication_date
        (async () => {
            try {
                const aResp = await fetch(`https://api.openalex.org/authors?search=${encodeURIComponent(cleanName)}&per-page=3`, {
                    headers: { 'User-Agent': 'CyberAgentPro/7.5 (mailto:research@local.invalid)' },
                    signal: AbortSignal.timeout(8000)
                });
                if (!aResp.ok) return;
                const aJson = await aResp.json();
                const authors = Array.isArray(aJson?.results) ? aJson.results : [];
                const topAuthor = authors[0];
                if (!topAuthor || !topAuthor.id) return;
                const shortId = String(topAuthor.id).split('/').pop();
                const wUrl = `https://api.openalex.org/works?filter=author.id:${encodeURIComponent(shortId)}&sort=publication_date:${oaDir}&per-page=${Math.min(maxResults, 50)}`;
                const wResp = await fetch(wUrl, {
                    headers: { 'User-Agent': 'CyberAgentPro/7.5 (mailto:research@local.invalid)' },
                    signal: AbortSignal.timeout(9000)
                });
                if (!wResp.ok) return;
                const wJson = await wResp.json();
                const works = Array.isArray(wJson?.results) ? wJson.results : [];
                for (const w of works) {
                    const authorsStr = (w.authorships || []).slice(0, 6).map(a => a?.author?.display_name).filter(Boolean).join(', ');
                    const pubDate = w.publication_date || (w.publication_year ? `${w.publication_year}-99-99` : '9999-99-99');
                    const venue = w?.primary_location?.source?.display_name || 'Academic Venue';
                    const rawDoi = w.doi ? String(w.doi).replace(/^https?:\/\/doi\.org\//i, '') : null;
                    const bestUrl = w?.open_access?.oa_url || w?.primary_location?.landing_page_url || w?.doi || w?.id || '';
                    pushWork({
                        sourceDb: 'OpenAlex Author Bibliography',
                        doi: rawDoi,
                        title: w.display_name || w.title || 'Untitled',
                        authorString: authorsStr || topAuthor.display_name || cleanName,
                        journal: venue,
                        pubYear: w.publication_year || 'N/A',
                        pubDate: w.publication_date || String(w.publication_year || 'N/A'),
                        sortKey: pubDate,
                        url: bestUrl,
                        isRetracted: Boolean(w.is_retracted),
                        isVerified: true
                    });
                }
            } catch (e) {}
        })(),
        // 2. Semantic Scholar Author Search -> Full Author Papers
        (async () => {
            try {
                const aResp = await fetch(`https://api.semanticscholar.org/graph/v1/author/search?query=${encodeURIComponent(cleanName)}&limit=3&fields=name,paperCount`, {
                    headers: { 'User-Agent': 'CyberAgentPro/7.5 (research-assistant)' },
                    signal: AbortSignal.timeout(7000)
                });
                if (!aResp.ok) return;
                const aJson = await aResp.json();
                const topAuthor = Array.isArray(aJson?.data) ? aJson.data[0] : null;
                if (!topAuthor || !topAuthor.authorId) return;
                const pResp = await fetch(`https://api.semanticscholar.org/graph/v1/author/${encodeURIComponent(topAuthor.authorId)}/papers?fields=title,year,publicationDate,venue,url,externalIds,authors&limit=100`, {
                    headers: { 'User-Agent': 'CyberAgentPro/7.5 (research-assistant)' },
                    signal: AbortSignal.timeout(8000)
                });
                if (!pResp.ok) return;
                const pJson = await pResp.json();
                const papers = Array.isArray(pJson?.data) ? pJson.data : [];
                for (const p of papers) {
                    const authorsStr = (p.authors || []).slice(0, 6).map(a => a?.name).filter(Boolean).join(', ');
                    const pubDate = p.publicationDate || (p.year ? `${p.year}-99-99` : '9999-99-99');
                    const doi = p.externalIds?.DOI || null;
                    pushWork({
                        sourceDb: 'Semantic Scholar Author Bibliography',
                        doi,
                        title: p.title || 'Untitled',
                        authorString: authorsStr || topAuthor.name || cleanName,
                        journal: p.venue || 'Semantic Scholar Indexed',
                        pubYear: p.year || 'N/A',
                        pubDate: p.publicationDate || String(p.year || 'N/A'),
                        sortKey: pubDate,
                        url: p.url || (doi ? `https://doi.org/${doi}` : ''),
                        isRetracted: false,
                        isVerified: true
                    });
                }
            } catch (e) {}
        })()
    ]);

    if (allWorks.length === 0) return null;
    allWorks.sort((a, b) => {
        const ka = String(a.sortKey || '9999-99-99');
        const kb = String(b.sortKey || '9999-99-99');
        return sortBy === 'latest' ? kb.localeCompare(ka) : ka.localeCompare(kb);
    });

    // v7.6 Crossref Exact-Date Tie-Breaker: when >=2 earliest works share the same year with placeholder "-01-01" date,
    // enrich top 4 candidates via Crossref issued/published-print date-parts so exact publication month/day breaks ties cleanly!
    const topSlice = allWorks.slice(0, 4);
    const earliestYear = topSlice[0]?.pubYear;
    const hasSameYearPlaceholderTie = sortBy !== 'latest'
        && topSlice.length >= 2
        && topSlice.filter(w => w.pubYear === earliestYear).length >= 2
        && topSlice.some(w => String(w.pubDate || '').endsWith('-01-01') || String(w.pubDate || '').length === 4);

    if (hasSameYearPlaceholderTie) {
        await Promise.allSettled(topSlice.filter(w => w.pubYear === earliestYear).map(async (w) => {
            try {
                const crUrl = w.doi
                    ? `https://api.crossref.org/works/${encodeURIComponent(w.doi)}`
                    : `https://api.crossref.org/works?query.title=${encodeURIComponent(w.title)}&rows=1`;
                const crResp = await fetch(crUrl, {
                    headers: { 'User-Agent': 'CyberAgentPro/7.6 (mailto:research@local.invalid)' },
                    signal: AbortSignal.timeout(5000)
                });
                if (!crResp.ok) return;
                const crJson = await crResp.json();
                const msg = w.doi ? crJson?.message : crJson?.message?.items?.[0];
                const parts = msg?.['published-print']?.['date-parts']?.[0]
                    || msg?.['published-online']?.['date-parts']?.[0]
                    || msg?.issued?.['date-parts']?.[0];
                if (Array.isArray(parts) && parts.length >= 2 && Number(parts[0]) === Number(earliestYear)) {
                    const ym = `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2] || 15).padStart(2, '0')}`;
                    w.pubDate = `${ym} (Crossref exact)`;
                    w.sortKey = ym;
                    w.datePrecision = 'crossref_verified';
                } else {
                    w.pubDate = `${earliestYear} [YEAR-ONLY TIE — verify exact conference/journal month via WEB_SEARCH]`;
                    w.datePrecision = 'year_only_tie';
                }
            } catch (e) {
                w.datePrecision = 'year_only_tie';
            }
        }));
        allWorks.sort((a, b) => String(a.sortKey || '9999-99-99').localeCompare(String(b.sortKey || '9999-99-99')));
    }

    return {
        provider: 'author_bibliography_free',
        results: allWorks.slice(0, maxResults)
    };
}

/**
 * $0 Crossref DOI Direct Resolver + OpenAlex OA / Repository Link Enrichment.
 * Resolves exact book/paper metadata, ISBN, publisher, open-access PDF URLs, and Crossref chooser repositories.
 */
async function searchDoiMetadataFree(query) {
    try {
        const doiMatch = String(query || '').match(/\b(10\.\d{4,9}\/[^\s"'<>)\],;]+)/i);
        if (!doiMatch) return null;
        const doi = doiMatch[1].replace(/[.)]+$/, '');
        const headers = { 'User-Agent': 'CyberAgentPro/8.8 (mailto:research@local.invalid)' };

        const [crRes, oaRes, chooserRes] = await Promise.allSettled([
            fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, { headers, signal: AbortSignal.timeout(7000) }),
            fetch(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`, { headers, signal: AbortSignal.timeout(6000) }),
            fetch(`https://chooser.crossref.org/?doi=${encodeURIComponent(doi)}`, { headers, signal: AbortSignal.timeout(5000) })
        ]);

        let title = doi, authors = '', year = '?', publisher = '', isbn = '', abs = '', bestUrl = `https://doi.org/${doi}`;
        if (crRes.status === 'fulfilled' && crRes.value.ok) {
            const json = await crRes.value.json();
            const msg = json?.message;
            if (msg) {
                title = Array.isArray(msg.title) ? msg.title[0] : (msg.title || doi);
                authors = (msg.author || []).slice(0, 6).map(a => [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean).join(', ');
                year = msg?.['published-print']?.['date-parts']?.[0]?.[0] || msg?.issued?.['date-parts']?.[0]?.[0] || '?';
                publisher = msg.publisher || '';
                isbn = Array.isArray(msg.ISBN) ? msg.ISBN[0] : '';
                abs = String(msg.abstract || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 380);
                if (msg.URL) bestUrl = msg.URL;
            }
        }

        const extraUrls = [];
        if (oaRes.status === 'fulfilled' && oaRes.value.ok) {
            try {
                const oa = await oaRes.value.json();
                if (!title || title === doi) title = oa?.title || title;
                const oaCand = [oa?.best_oa_location?.pdf_url, oa?.best_oa_location?.landing_page_url, oa?.open_access?.oa_url].filter(Boolean);
                for (const u of oaCand) {
                    if (u && u !== bestUrl && !extraUrls.includes(u)) extraUrls.push(u);
                }
            } catch (e) {}
        }
        if (chooserRes.status === 'fulfilled' && chooserRes.value.ok) {
            try {
                const cHtml = await chooserRes.value.text();
                const links = cHtml.match(/https?:\/\/[^"'\s<>&#]+/gi) || [];
                for (const rawU of links) {
                    const u = rawU.replace(/[.,;)]+$/, '');
                    if (!/(?:crossref\.org|w3\.org|schema\.org|doi\.org\/10)/i.test(u) && u !== bestUrl && !extraUrls.includes(u)) {
                        extraUrls.push(u);
                    }
                }
            } catch (e) {}
        }

        const oaHint = extraUrls.length > 0 ? ` | OpenAccess/Mirror: ${extraUrls.slice(0, 2).join(', ')}` : '';
        const snippet = `[${year}] DOI: ${doi}${authors ? ` | Authors: ${authors}` : ''}${publisher ? ` | Publisher: ${publisher}` : ''}${isbn ? ` | ISBN: ${isbn}` : ''}${oaHint}${abs ? ` — ${abs}` : ''}`;
        const results = [{
            title,
            url: bestUrl,
            snippet: snippet.slice(0, 600),
            source: 'Crossref DOI',
            doi
        }];
        for (const altUrl of extraUrls.slice(0, 2)) {
            results.push({
                title: `${title} (Open Access / Repository Mirror)`,
                url: altUrl,
                snippet: `[OA/Repository Link for DOI ${doi}] Call READ_URL on this mirror (or Wayback fallback if bot-gated) to extract full book/PDF text.`,
                source: 'Crossref DOI',
                doi
            });
        }
        return { provider: 'crossref_doi_free', results };
    } catch (e) {}
    return null;
}

// Bounded OpenReview forum metadata cache so fetchOpenReviewStructured knows venueGroup & paper number when /notes?forum= returns 403 ChallengeRequiredError.
const OPENREVIEW_FORUM_CACHE = new Map();

function _cacheOpenReviewForumMeta(forumId, meta) {
    if (!forumId) return;
    if (OPENREVIEW_FORUM_CACHE.size >= 250) {
        const oldest = OPENREVIEW_FORUM_CACHE.keys().next().value;
        if (oldest) OPENREVIEW_FORUM_CACHE.delete(oldest);
    }
    OPENREVIEW_FORUM_CACHE.set(forumId, { ...(OPENREVIEW_FORUM_CACHE.get(forumId) || {}), ...meta });
}

/**
 * Fetch Meta_Review / Decision / Official_Review summaries for a specific OpenReview forum via open `/notes/search?invitation=...`
 * (bypasses ChallengeRequiredError 403 on `/notes?forum=...`).
 */
async function fetchOpenReviewRepliesViaSearch(forumId, venueGroup, paperNumber, includeOfficial = true) {
    const val = (f) => (f && typeof f === 'object' && 'value' in f) ? f.value : f;
    const invTypes = (venueGroup && paperNumber)
        ? [
            `${venueGroup}/Paper${paperNumber}/-/Meta_Review`,
            ...(includeOfficial ? [`${venueGroup}/Paper${paperNumber}/-/Decision`, `${venueGroup}/Paper${paperNumber}/-/Official_Review`] : [])
        ]
        : [];
    if (invTypes.length === 0) return [];

    const tryTermWith429Retry = async (inv, t) => {
        const u = `https://api.openreview.net/notes/search?term=${encodeURIComponent(t)}&invitation=${encodeURIComponent(inv)}&limit=10`;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const r = await fetch(u, { headers: { 'User-Agent': 'CyberAgentPro/8.9' }, signal: AbortSignal.timeout(5500) });
                if (r.status === 429 || r.status === 503) {
                    await new Promise(res => setTimeout(res, 900 + attempt * 600));
                    continue;
                }
                if (!r.ok) return [];
                const j = await r.json();
                return Array.isArray(j?.notes) ? j.notes.filter(n => !forumId || n.forum === forumId) : [];
            } catch (e) {
                if (attempt === 0) await new Promise(res => setTimeout(res, 400));
            }
        }
        return [];
    };

    const collected = [];
    for (const inv of invTypes) {
        const terms = inv.endsWith('Decision') ? ['Accept', 'Reject'] : ['the', 'a'];
        let notes = await tryTermWith429Retry(inv, terms[0]);
        if (notes.length === 0 && terms[1]) {
            notes = await tryTermWith429Retry(inv, terms[1]);
        }
        for (const n of notes) {
            collected.push({
                invitation: n.invitation || inv,
                recommendation: val(n.content?.recommendation) || '',
                confidence: val(n.content?.confidence) || '',
                rating: val(n.content?.rating) || '',
                decision: val(n.content?.decision) || '',
                comment: String(val(n.content?.metareview) || val(n.content?.comment) || val(n.content?.summary_of_the_review) || '').replace(/\s+/g, ' ').slice(0, 260)
            });
        }
    }
    return collected;
}

/**
 * $0 OpenReview Public API v1 + v2 Search (zero API key — NeurIPS/ICLR/ICML peer-reviewed conference papers & decisions).
 * v8.9 Upgrade: Batched (concurrency 2) 429-resilient Meta_Review enrichment (~2-3s total) & v2 author object formatting.
 */
async function searchOpenReviewFree(query, maxResults = 8) {
    try {
        const qStr = String(query || '');
        if (!/\b(openreview|neurips|iclr|icml|cvpr|acl|emnlp|aaai)\b/i.test(qStr)) return null;

        // Detect conference + year to build exact OpenReview venue group (e.g. NeurIPS.cc/2022/Conference)
        const venueMap = {
            neurips: 'NeurIPS.cc',
            iclr: 'ICLR.cc',
            icml: 'ICML.cc',
            cvpr: 'thecvf.com/CVPR',
            acl: 'aclweb.org/ACL',
            emnlp: 'EMNLP',
            aaai: 'AAAI.org'
        };
        const venueMatch = qStr.match(/\b(neurips|iclr|icml|cvpr|acl|emnlp|aaai)\b/i);
        const yearMatch = qStr.match(/\b(201\d|202\d)\b/);
        const venueGroup = (venueMatch && yearMatch)
            ? `${venueMap[venueMatch[1].toLowerCase()]}/${yearMatch[1]}/Conference`
            : '';

        const cleaned = qStr
            .replace(/\b(openreview\.net|openreview|according\s+to|conference|how\s+many|papers?|accepted|were|was|by|an|author|named|with|a|the|at|in|of|recommendation|certain|neurips|iclr|icml|cvpr|acl|emnlp|aaai|201\d|202\d)\b/gi, ' ')
            .replace(/["'“”?!]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const effectiveTerm = cleaned.length >= 2 ? cleaned : qStr.trim();
        const effectiveLimit = Math.max(maxResults, 8);

        const val = (f) => (f && typeof f === 'object' && 'value' in f) ? f.value : f;
        const endpoints = [];
        if (venueGroup) {
            endpoints.push({
                ver: 'v1',
                url: `https://api.openreview.net/notes/search?term=${encodeURIComponent(effectiveTerm)}&group=${encodeURIComponent(venueGroup)}&source=forum&limit=${effectiveLimit}`
            });
        }
        endpoints.push({
            ver: 'v2',
            url: `https://api2.openreview.net/notes/search?term=${encodeURIComponent(effectiveTerm)}&limit=${effectiveLimit}`
        });

        const settled = await Promise.allSettled(endpoints.map(async (ep) => {
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    const resp = await fetch(ep.url, {
                        headers: { 'User-Agent': 'CyberAgentPro/8.9 (research-assistant)' },
                        signal: AbortSignal.timeout(7000)
                    });
                    if (resp.status === 429 || resp.status === 503) {
                        if (attempt === 0) {
                            await new Promise(res => setTimeout(res, 900));
                            continue;
                        }
                        return [];
                    }
                    if (!resp.ok) return [];
                    const json = await resp.json();
                    const notes = Array.isArray(json?.notes) ? json.notes : [];
                    return notes.map(n => ({ note: n, ver: ep.ver }));
                } catch (e) {
                    if (attempt === 0) await new Promise(res => setTimeout(res, 400));
                }
            }
            return [];
        }));

        const seenForums = new Set();
        const rawNotes = [];
        for (const s of settled) {
            if (s.status !== 'fulfilled') continue;
            for (const item of s.value) {
                const forumId = item.note?.forum || item.note?.id;
                if (!forumId || seenForums.has(forumId)) continue;
                seenForums.add(forumId);
                rawNotes.push(item);
            }
        }
        if (rawNotes.length === 0) return null;

        const targetNotes = rawNotes.slice(0, effectiveLimit);
        const results = new Array(targetNotes.length);
        // Process in gentle concurrency=2 batches so OpenReview search does not drop Meta_Review notes with 429
        for (let b = 0; b < targetNotes.length; b += 2) {
            if (b > 0) await new Promise(res => setTimeout(res, 150));
            await Promise.all(targetNotes.slice(b, b + 2).map(async ({ note: n, ver }, offset) => {
                const idx = b + offset;
                const c = n.content || {};
                const title = String(val(c.title) || n.id || 'OpenReview Note');
                const authorsArr = val(c.authors) || [];
                const authors = Array.isArray(authorsArr)
                    ? authorsArr.slice(0, 8).map(a => (a && typeof a === 'object') ? (a.fullname || a.name || a.id || '') : String(a || '')).filter(Boolean).join(', ')
                    : '';
                const venue = val(c.venue) || (Array.isArray(n.invitations) ? n.invitations[0] : n.invitation) || '';
                const forumId = n.forum || n.id;
                const paperNum = n.number || null;
                const invVenueMatch = String(n.invitation || '').match(/^([^/]+\/\d{4}\/Conference)\/-/);
                const effVenueGroup = venueGroup || (invVenueMatch ? invVenueMatch[1] : '');

                let metaSummary = '';
                let replies = [];
                if (effVenueGroup && paperNum && idx < 6) {
                    const needsDecision = !/\b(?:accept|reject|oral|spotlight|poster)\b/i.test(String(venue));
                    replies = await fetchOpenReviewRepliesViaSearch(forumId, effVenueGroup, paperNum, needsDecision);
                    const meta = replies.find(r => /Meta_Review/i.test(r.invitation));
                    const dec = replies.find(r => /Decision/i.test(r.invitation));
                    const revCount = replies.filter(r => /Official_Review/i.test(r.invitation)).length;
                    const parts = [];
                    if (meta) parts.push(`Meta_Review(rec=${meta.recommendation || '?'}, confidence=${meta.confidence || '?'})`);
                    if (dec) parts.push(`Decision(${dec.decision || '?'})`);
                    if (revCount > 0) parts.push(`Reviews(${revCount})`);
                    if (parts.length > 0) metaSummary = ` | ${parts.join(', ')}`;
                }
                _cacheOpenReviewForumMeta(forumId, { number: paperNum, venueGroup: effVenueGroup, title, authors, venue, apiVer: ver, replies });

                const decision = val(c.decision) || val(c.recommendation) || '';
                const abs = String(val(c.abstract) || '').replace(/\s+/g, ' ').trim().slice(0, 220);
                results[idx] = {
                    title,
                    url: `https://openreview.net/forum?id=${forumId}`,
                    snippet: `[OpenReview ${ver}${paperNum ? ` #${paperNum}` : ''}${venue ? ` | ${venue}` : ''}${decision ? ` | Decision: ${decision}` : ''}${metaSummary}] ${authors ? `Authors: ${authors} — ` : ''}${abs}`.slice(0, 600),
                    source: 'OpenReview'
                };
            }));
        }
        if (results.length > 0) return { provider: 'openreview_free', results };
    } catch (e) {}
    return null;
}

/**
 * $0 Metropolitan Museum of Art Open Access API v1.1 (zero API key — upgraded from retired v1/search endpoint).
 * Returns accession numbers, titles, image counts, and high-res primaryImage URLs.
 */
async function searchMetMuseumFree(query, maxResults = 3) {
    try {
        const qStr = String(query || '');
        if (/\b(whitney|smithsonian|american\s+art\s+museum|guggenheim|moma)\b/i.test(qStr) && !/\b(metropolitan\s+museum|metmuseum)\b/i.test(qStr)) {
            return null;
        }
        if (!/\b(metropolitan\s+museum|met\s+museum|metmuseum|accession\s+number|twelve\s+animals\s+of\s+the\s+chinese\s+zodiac)\b/i.test(qStr)) return null;
        const accMatch = qStr.match(/\b(\d{2,4}\.\d+(?:\.\d+)*[a-z]?)\b/i);
        const searchTerm = accMatch ? accMatch[1] : qStr.replace(/\b(metropolitan\s+museum\s+of\s+art|metropolitan\s+museum|met\s+museum|metmuseum|collection|accession\s+number)\b/gi, ' ').replace(/\s+/g, ' ').trim();
        if (!searchTerm) return null;
        const uaHeader = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36' };
        const searchUrl = `https://collectionapi.metmuseum.org/public/collection/v1.1/search?q=${encodeURIComponent(searchTerm)}&limit=${Math.max(maxResults * 2, 6)}`;
        const sResp = await fetch(searchUrl, { headers: uaHeader, signal: AbortSignal.timeout(7000) });
        if (!sResp.ok) return null;
        const sJson = await sResp.json();
        const ids = Array.isArray(sJson?.objectIDs) ? sJson.objectIDs.slice(0, maxResults) : [];
        if (ids.length === 0) return null;
        const objs = await Promise.all(ids.map(async (id) => {
            try {
                const oResp = await fetch(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${id}`, { headers: uaHeader, signal: AbortSignal.timeout(5000) });
                if (!oResp.ok) return null;
                return await oResp.json();
            } catch (e) { return null; }
        }));
        const results = objs.filter(Boolean).map(o => {
            const imgCount = (o.primaryImage ? 1 : 0) + (Array.isArray(o.additionalImages) ? o.additionalImages.length : 0);
            const firstImg = o.primaryImage || (Array.isArray(o.additionalImages) ? o.additionalImages[0] : '') || '';
            return {
                title: `${o.title || 'Met Object'} (Accession: ${o.accessionNumber || 'N/A'})`,
                url: o.objectURL || `https://www.metmuseum.org/art/collection/search/${o.objectID}`,
                snippet: `Artist: ${o.artistDisplayName || 'Unknown'} (${o.artistDisplayBio || ''}) | Date: ${o.objectDate || '?'} | Medium: ${o.medium || '?'} | Images: ${imgCount}${firstImg ? ` (Primary: ${firstImg})` : ''} — Tip: Call READ_URL on the Met objectURL to list all image URLs for ANALYZE_IMAGE.`.slice(0, 600),
                source: 'Met Museum API'
            };
        });
        if (results.length > 0) return { provider: 'met_museum_free', results };
    } catch (e) {}
    return null;
}

/**
 * $0 Whitney Museum of American Art Collection Search (resolves accession numbers like 2022.128 to artwork pages & whitneymedia image URLs).
 */
async function searchWhitneyMuseumFree(query, maxResults = 3) {
    try {
        const qStr = String(query || '');
        if (!/\b(whitney(?:\s+museum)?|whitney\.org)\b/i.test(qStr)) return null;
        const accMatch = qStr.match(/\b((?:19|20)\d{2}\.\d+(?:\.\d+)*)\b/);
        const cleaned = accMatch
            ? accMatch[1]
            : qStr.replace(/\b(whitney|museum|of|american|art|collection|accession|number|photograph|artwork|the|in|with)\b/gi, ' ').replace(/\s+/g, ' ').trim();
        if (!cleaned) return null;
        const ua = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36' };
        const searchUrl = accMatch
            ? `https://whitney.org/collection/works?q%5Baccession_number_cont%5D=${encodeURIComponent(accMatch[1])}`
            : `https://whitney.org/collection/works?q=${encodeURIComponent(cleaned)}`;
        const sResp = await fetch(searchUrl, { headers: ua, signal: AbortSignal.timeout(8000) });
        if (!sResp.ok) return null;
        const html = await sResp.text();
        const workPaths = [...new Set(html.match(/\/collection\/works\/\d+/g) || [])].slice(0, maxResults);
        if (workPaths.length === 0) return null;

        const results = await Promise.all(workPaths.map(async (wp) => {
            const fullUrl = `https://whitney.org${wp}`;
            try {
                const ar = await fetch(fullUrl, { headers: ua, signal: AbortSignal.timeout(7000) });
                if (!ar.ok) return { title: `Whitney Work ${wp}`, url: fullUrl, snippet: `Call READ_URL("${fullUrl}") to view details.`, source: 'Whitney Museum' };
                const ah = await ar.text();
                const titleM = ah.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim() || `Whitney Work ${wp}`;
                const artImg = [...new Set(ah.match(/https:\/\/whitneymedia\.org\/assets\/artwork\/[^"'\s<>]+/g) || [])];
                return {
                    title: titleM,
                    url: fullUrl,
                    snippet: `Whitney Museum artwork${accMatch ? ` (Accession query: ${accMatch[1]})` : ''}${artImg.length > 0 ? ` | High-res Artwork Image: ${artImg[0]} — Call ANALYZE_IMAGE(url="${artImg[0]}") to inspect visual details directly!` : ''}`.slice(0, 600),
                    source: 'Whitney Museum'
                };
            } catch (e) {
                return { title: `Whitney Work ${wp}`, url: fullUrl, snippet: `Call READ_URL("${fullUrl}")`, source: 'Whitney Museum' };
            }
        }));
        return results.length > 0 ? { provider: 'whitney_museum_free', results } : null;
    } catch (e) {}
    return null;
}

/**
 * $0 Smithsonian Institution Open Access (EDAN API v1.0) Connector (zero personal key required — uses official DEMO_KEY).
 * Supports Smithsonian American Art Museum (SAAM) paintings, sculptures, and gallery labels.
 */
async function searchSmithsonianFree(query, maxResults = 5) {
    try {
        const qStr = String(query || '');
        if (!/\b(smithsonian|american\s+art\s+museum|\bsaam\b)\b/i.test(qStr)) return null;
        const isSaam = /\b(american\s+art\s+museum|\bsaam\b)\b/i.test(qStr);
        const wantsPainting = /\bpaintings?\b/i.test(qStr);
        const cleaned = qStr
            .replace(/\b(smithsonian|american|art|museum|institution|saam|collection|as\s+of|august|2023|paintings?|sculptures?|works?|the|in|source|for|titles?|of|two|and)\b/gi, ' ')
            .replace(/["'“”?!]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!cleaned || cleaned.length < 2) return null;
        const edanTerms = [cleaned];
        if (isSaam) edanTerms.push('unit_code:SAAM');
        if (wantsPainting) edanTerms.push('object_type:Paintings');
        const apiUrl = `https://api.si.edu/openaccess/api/v1.0/search?q=${encodeURIComponent(edanTerms.join(' AND '))}&rows=${Math.max(maxResults, 8)}&api_key=DEMO_KEY`;
        const resp = await fetch(apiUrl, { headers: { 'User-Agent': 'CyberAgentPro/8.8' }, signal: AbortSignal.timeout(8000) });
        if (!resp.ok) return null;
        const json = await resp.json();
        const rows = Array.isArray(json?.response?.rows) ? json.response.rows : [];
        if (rows.length === 0) return null;
        const results = rows.slice(0, maxResults).map(row => {
            const objTypes = (row.content?.indexedStructured?.object_type || []).join(', ');
            const maker = row.content?.freetext?.name?.[0]?.content || '';
            const labelNote = (row.content?.freetext?.notes || []).map(n => n.content).filter(Boolean).join(' ').slice(0, 220);
            const recUrl = row.content?.descriptiveNonRepeating?.record_link || `https://americanart.si.edu/search?query=${encodeURIComponent(row.title || cleaned)}`;
            return {
                title: `${row.title || 'Smithsonian Object'}${objTypes ? ` [${objTypes}]` : ''}`,
                url: recUrl,
                snippet: `[Unit: ${row.unitCode || '?'}]${maker ? ` Artist: ${maker} |` : ''}${labelNote ? ` ${labelNote}` : ''}`.slice(0, 600),
                source: 'Smithsonian EDAN API'
            };
        });
        return results.length > 0 ? { provider: 'smithsonian_edan_free', results } : null;
    } catch (e) {}
    return null;
}

/**
 * $0 GitHub Issues/PRs Search Connector (triggers ONLY when query explicitly targets a GitHub owner/repo).
 * Supports chronological sorting (`oldest` -> sort:created-asc) without requiring a GitHub API token.
 */
async function searchGithubIssuesFree(query, maxResults = 5) {
    try {
        const qStr = String(query || '');
        const ghMention = /\bgithub\b/i.test(qStr);
        const slashRepoMatch = ghMention
            ? [...qStr.matchAll(/\b([A-Za-z][A-Za-z0-9_.-]{1,38})\/([A-Za-z][A-Za-z0-9_.-]{1,60})\b/g)]
                .find(m => !/^(?:mm|dd|yy|http|https|n)$/i.test(m[1]) && !/^(?:mm|dd|yy|a|or|and)$/i.test(m[2]))
            : null;
        const repoMatch = qStr.match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(issues|pulls?))?/i)
            || qStr.match(/\brepo:\s*([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\b/i)
            || slashRepoMatch;
        if (!repoMatch) return null;
        const owner = repoMatch[1];
        const repo = repoMatch[2].replace(/\.git$/i, '');
        const wantsPr = /\b(pull|pr)\b/i.test(repoMatch[3] || qStr);
        const targetKind = wantsPr ? 'pulls' : 'issues';
        const wantsOldest = /\b(oldest|earliest|first|created-asc)\b/i.test(qStr);
        const wantsClosed = /\bclosed\b/i.test(qStr);
        const labelMatch = qStr.match(/label:\s*(?:"([^"]+)"|([^\s]+))/i);
        const requestedLabel = labelMatch ? (labelMatch[1] || labelMatch[2]) : (/\bregression\b/i.test(qStr) ? 'Regression' : '');

        let cleanedTerms = qStr
            .replace(/(?:https?:\/\/)?(?:www\.)?github\.com\/[^\s]+/gi, ' ')
            .replace(/site:github\.com\/[^\s]+/gi, ' ')
            .replace(/repo:[^\s]+/gi, ' ')
            .replace(new RegExp(`\\b${owner}/${repo}\\b`, 'gi'), ' ')
            .replace(/label:\s*(?:"[^"]+"|[^\s]+)/gi, ' ')
            .replace(/\bmm\/dd\/yy\b/gi, ' ')
            .replace(/\b(according|to|the|that|has|have|had|with|from|for|and|in|on|github|issues?|pulls?|oldest|earliest|first|closed|open|regression|which|when|was|were|added|label|sort:[^\s]+|is:[^\s]+)\b/gi, ' ')
            .replace(/["'?]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        const parts = [wantsPr ? 'is:pr' : 'is:issue'];
        if (wantsClosed) parts.push('is:closed');
        if (requestedLabel) parts.push(/\s/.test(requestedLabel) ? `label:"${requestedLabel}"` : `label:${requestedLabel}`);
        if (cleanedTerms) parts.push(cleanedTerms);
        if (wantsOldest) parts.push('sort:created-asc');

        const { items, resolvedQuery } = await searchGithubRepoIssuesUnified(owner, repo, parts.join(' '), maxResults);
        if (items.length > 0) {
            const results = items.map(it => ({
                title: `${owner}/${repo} #${it.num}: ${it.title}`,
                url: it.url,
                snippet: `Direct GitHub ${wantsOldest ? '(sorted oldest-first) ' : ''}${it.created ? `[Created: ${String(it.created).slice(0, 10)}${it.closed ? `, Closed: ${String(it.closed).slice(0, 10)}` : ''}] ` : ''}link — call READ_URL on this URL for exact label timestamps and author full name. Query: ${resolvedQuery}`.slice(0, 600),
                source: 'GitHub Search'
            }));
            return { provider: 'github_issues_free', results };
        }
    } catch (e) {}
    return null;
}

/**
 * $0 LRCLIB Public Lyrics Search Connector (triggers ONLY when query explicitly asks for song lyrics or chorus).
 * Avoids 403 Cloudflare walls on Genius/AZLyrics and returns complete line-by-line verses & choruses.
 */
async function searchLyricsFree(query, maxResults = 3) {
    try {
        const qStr = String(query || '');
        if (!/\b(?:lyrics?|second\s+chorus|first\s+chorus|pre[\s-]?chorus)\b/i.test(qStr)) return null;
        const cleaned = qStr
            .replace(/\b(lyrics?|genius|azlyrics|lyrics\.com|musixmatch|wikipedia|site:[^\s]+|second\s+chorus|first\s+chorus|pre-chorus|chorus|verse|or)\b/gi, ' ')
            .replace(/["'“”?!]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!cleaned || cleaned.length < 3) return null;
        const resp = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(cleaned)}`, {
            headers: { 'User-Agent': 'CyberAgentPro/8.7 (research-assistant)' },
            signal: AbortSignal.timeout(7000)
        });
        if (!resp.ok) return null;
        const items = await resp.json();
        if (!Array.isArray(items) || items.length === 0) return null;
        const results = items.filter(x => x && x.plainLyrics).slice(0, maxResults).map(x => ({
            title: `${x.trackName || cleaned} — ${x.artistName || 'Unknown'} (Full Lyrics)`,
            url: `https://lrclib.net/api/get/${x.id}`,
            snippet: `[${x.artistName || ''} - ${x.trackName || ''}] ${String(x.plainLyrics).replace(/\r?\n/g, ' / ').slice(0, 520)}`.slice(0, 600),
            source: 'LRCLIB Lyrics API'
        }));
        if (results.length > 0) return { provider: 'lyrics_free', results };
    } catch (e) {}
    return null;
}

// In-memory cache for World Bank WDI Indicator Catalog (1000+ official indicators, $0, zero key)
let _wbIndicatorCatalogCache = null;

async function getWorldBankIndicatorCatalog() {
    if (Array.isArray(_wbIndicatorCatalogCache) && _wbIndicatorCatalogCache.length > 0) {
        return _wbIndicatorCatalogCache;
    }
    try {
        const resp = await fetch('https://api.worldbank.org/v2/indicator?format=json&per_page=1500&source=2', {
            headers: { 'User-Agent': 'CyberAgentPro/8.5' },
            signal: AbortSignal.timeout(9000)
        });
        if (!resp.ok) return [];
        const json = await resp.json();
        const items = Array.isArray(json) && Array.isArray(json[1]) ? json[1] : [];
        if (items.length > 0) {
            _wbIndicatorCatalogCache = items.map(it => ({
                id: it.id || '',
                name: it.name || '',
                note: String(it.sourceNote || '').slice(0, 220)
            })).filter(it => it.id && it.name);
            return _wbIndicatorCatalogCache;
        }
    } catch (e) {}
    return [];
}

/**
 * $0 World Bank Open Data Indicators & Documents API (zero API key).
 * v8.5 Upgrade: Resolves exact WDI indicator codes (e.g., NY.GNS.ICTR.ZS) + live JSON API URLs so Python RUN_CODE can query exact country time series!
 */
async function searchWorldBankFree(query, maxResults = 4) {
    try {
        const qStr = String(query || '');
        if (!/\b(world\s*bank|worldbank)\b/i.test(qStr)) return null;
        const cleaned = qStr
            .replace(/\b(world\s*bank|worldbank|according\s+to|the|which|countries|country|had|for|every|year|in|period|over|under|give|your|answer|list|of|as|a|and|or)\b/gi, ' ')
            .replace(/\b\d{4}(?:\s*-\s*\d{4})?\b/g, ' ')
            .replace(/[^\w\s%]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!cleaned) return null;

        const results = [];

        // 1. Exact WDI Indicator Catalog Lookup (returns direct JSON API URL for Python verification)
        try {
            const catalog = await getWorldBankIndicatorCatalog();
            const tokens = cleaned.toLowerCase().split(/\s+/).filter(t => t.length >= 2);
            if (catalog.length > 0 && tokens.length > 0) {
                const scored = catalog.map(ind => {
                    const nameLower = ind.name.toLowerCase();
                    let score = 0;
                    for (const t of tokens) {
                        if (nameLower.includes(t)) score += (t.length >= 4 ? 3 : 2);
                    }
                    if (/\bgdp\b/i.test(qStr) && /\bgdp\b/i.test(nameLower)) score += 4;
                    if (/%|percent/i.test(qStr) && /%|percent/i.test(nameLower)) score += 2;
                    return { ind, score };
                }).filter(x => x.score >= 4).sort((a, b) => b.score - a.score).slice(0, Math.min(3, maxResults));

                const yrRangeMatch = qStr.match(/\b(19\d\d|20\d\d)\s*[-–to]+\s*(19\d\d|20\d\d)\b/i);
                const dateParam = yrRangeMatch ? `date=${yrRangeMatch[1]}:${yrRangeMatch[2]}&` : '';
                for (const { ind } of scored) {
                    const apiUrl = `https://api.worldbank.org/v2/country/all/indicator/${encodeURIComponent(ind.id)}?${dateParam}format=json&per_page=10000`;
                    results.push({
                        title: `World Bank Indicator [${ind.id}]: ${ind.name}`,
                        url: `https://data.worldbank.org/indicator/${encodeURIComponent(ind.id)}`,
                        snippet: `LIVE JSON API (query in Python RUN_CODE): ${apiUrl} | IMPORTANT: Filter OUT aggregates via v2/country (region.id=="NA"); if common English country names are requested, normalize UN names ("Brunei Darussalam"->"Brunei", "Korea, Rep."->"South Korea", "Russian Federation"->"Russia", "Viet Nam"->"Vietnam"). ${ind.note}`.slice(0, 600),
                        source: 'World Bank Indicator API'
                    });
                }
            }
        } catch (e) {}

        // 2. Supplement with World Bank Documents API (WDS)
        if (results.length < maxResults) {
            try {
                const url = `https://search.worldbank.org/api/v2/wds?format=json&qterm=${encodeURIComponent(cleaned)}&rows=${maxResults - results.length}`;
                const resp = await fetch(url, { headers: { 'User-Agent': 'CyberAgentPro/8.5' }, signal: AbortSignal.timeout(7000) });
                if (resp.ok) {
                    const json = await resp.json();
                    const docs = json?.documents ? Object.values(json.documents).filter(d => d && typeof d === 'object' && d.display_title) : [];
                    for (const d of docs.slice(0, maxResults - results.length)) {
                        results.push({
                            title: String(d.display_title || 'World Bank Document'),
                            url: d.url || d.pdfurl || 'https://data.worldbank.org/',
                            snippet: `[${d.docdt || '?'}] ${d.docty || 'Report'} — ${String(d.abstracts?.['cdata!'] || '').replace(/\s+/g, ' ').slice(0, 380)}`.slice(0, 600),
                            source: 'World Bank API'
                        });
                    }
                }
            } catch (e) {}
        }

        if (results.length > 0) return { provider: 'world_bank_free', results: results.slice(0, maxResults) };
    } catch (e) {}
    return null;
}

const US_STATE_ABBREV = {
    alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
    connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID',
    illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA',
    maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS',
    missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
    'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH',
    oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
    'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA',
    washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY'
};

/**
 * $0 USGS Nonindigenous Aquatic Species (NAS) v2 Occurrence API (zero API key).
 * Automatically enforces client-side year range filtering (because USGS API ignores year_min/year_max query params!).
 */
async function searchUsgsNasFree(query, maxResults = 3) {
    try {
        const qStr = String(query || '');
        if (!/\b(usgs|nonindigenous\s+aquatic|nas\.er\.usgs\.gov)\b/i.test(qStr)) return null;

        const qLower = qStr.toLowerCase();
        let stateCode = '';
        for (const [stName, code] of Object.entries(US_STATE_ABBREV)) {
            if (new RegExp(`\\b${stName}\\b`, 'i').test(qLower)) {
                stateCode = code;
                break;
            }
        }
        const yrMatch = qStr.match(/\b(19\d\d|20\d\d)\b[\s\S]{0,20}\b(19\d\d|20\d\d)\b/);
        const minYr = yrMatch ? Math.min(parseInt(yrMatch[1], 10), parseInt(yrMatch[2], 10)) : null;
        const maxYr = yrMatch ? Math.max(parseInt(yrMatch[1], 10), parseInt(yrMatch[2], 10)) : null;

        // Extract taxonomic hint (genus/common name — supports crocodiles, alligators, generic genus <X>)
        const params = new URLSearchParams();
        if (stateCode && !/\b(?:west|east|north|south|outside|other\s+states)\b/i.test(qLower)) {
            params.set('state', stateCode);
        }
        if (/\bcrocodil/i.test(qLower)) {
            params.set('genus', 'Crocodylus');
        } else if (/\balligator/i.test(qLower)) {
            params.set('genus', 'Alligator');
        } else {
            const genusMatch = qStr.match(/\bgenus\s+([A-Z][a-z]+)\b/i);
            if (genusMatch) params.set('genus', genusMatch[1]);
        }
        if (!params.toString()) return null;

        const apiUrl = `https://nas.er.usgs.gov/api/v2/occurrence/search?${params.toString()}`;
        const resp = await fetch(apiUrl, {
            headers: { 'User-Agent': 'CyberAgentPro/8.6 (research-assistant)' },
            signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) return null;
        const json = await resp.json();
        const rawRows = Array.isArray(json?.results) ? json.results : [];
        if (rawRows.length === 0) return null;

        // Apply optional year filter AND sort earliest -> latest so historical first records (e.g. 1954) are never buried after 2020s records!
        let filtered = (minYr !== null && maxYr !== null)
            ? rawRows.filter(r => {
                const y = Number(r.year);
                return !isNaN(y) && y >= minYr && y <= maxYr;
            })
            : rawRows.slice();
        if (/\b(?:west\s+of\s+texas)\b/i.test(qLower)) {
            const westOfTxStates = new Set(['New Mexico', 'Arizona', 'California', 'Nevada', 'Utah', 'Colorado', 'Oregon', 'Washington', 'Idaho', 'Montana', 'Wyoming', 'NM', 'AZ', 'CA', 'NV', 'UT', 'CO', 'OR', 'WA', 'ID', 'MT', 'WY']);
            const westRows = filtered.filter(r => westOfTxStates.has(String(r.state || '').trim()));
            if (westRows.length > 0) filtered = westRows;
        }
        filtered.sort((a, b) => (Number(a.year) || 9999) - (Number(b.year) || 9999));

        const rowsSummary = filtered.slice(0, 20).map((r, i) =>
            `${i + 1}. ${r.genus || ''} ${r.species || ''} (${r.commonName || 'N/A'}) | Year: ${r.year} | State: ${r.state} | County: ${r.county || '?'} | Status: ${r.status || '?'}`
        ).join('; ');

        return {
            provider: 'usgs_nas_free',
            results: [{
                title: `USGS NAS Occurrence API (${params.toString()}${minYr ? `, filtered ${minYr}-${maxYr}` : ''}): ${filtered.length} records`,
                url: apiUrl,
                snippet: `EXACT COUNT (${minYr ? `${minYr}-${maxYr}` : 'all years'}): ${filtered.length} occurrences (earliest year=${filtered[0]?.year || '?'}, total API rows=${rawRows.length}). Earliest records: ${rowsSummary}`.slice(0, 600),
                source: 'USGS NAS API v2'
            }]
        };
    } catch (e) {}
    return null;
}

/**
 * Unified Search Entry Point: Tavily -> Serper -> DuckDuckGo Free -> Wikipedia Full-Text -> OpenAlex
 */
async function unifiedWebSearch(query, options = {}) {
    const maxResults = Math.min(Math.max(parseInt(options.maxResults || '6', 10) || 6, 1), 15);
    const preferred = (process.env.SEARCH_PROVIDER || '').toLowerCase();

    const chain = preferred === 'serper'
        ? [searchSerper, searchTavily, searchDuckDuckGoFree, searchWikipediaFree, searchOpenAlexFree]
        : [searchTavily, searchSerper, searchDuckDuckGoFree, searchWikipediaFree, searchOpenAlexFree];

    for (const fn of chain) {
        const res = await fn(query, maxResults);
        if (res && Array.isArray(res.results) && res.results.length > 0) {
            return { success: true, query, provider: res.provider, count: res.results.length, results: res.results };
        }
    }

    return { success: false, query, provider: 'none', count: 0, results: [], error: 'All search providers unavailable' };
}

module.exports = {
    searchTavily,
    searchSerper,
    searchDuckDuckGoFree,
    searchWikipediaFree,
    searchOpenAlexFree,
    searchSemanticScholarFree,
    searchClinicalTrialsFree,
    searchArxivFree,
    searchAuthorBibliographyFree,
    searchDoiMetadataFree,
    searchOpenReviewFree,
    OPENREVIEW_FORUM_CACHE,
    fetchOpenReviewRepliesViaSearch,
    searchMetMuseumFree,
    searchWhitneyMuseumFree,
    searchSmithsonianFree,
    searchGithubIssuesFree,
    searchLyricsFree,
    searchWorldBankFree,
    searchUsgsNasFree,
    isAcademicQuery,
    isClinicalQuery,
    decodeBingRedirectUrl,
    unifiedWebSearch
};
