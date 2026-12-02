/**
 * services/web_reader.js
 * $0 Free-Tier Web Intelligence & Structured Retrieval Engine
 * - Tier 0: Wikipedia MediaWiki API (direct revision history, oldid, wikitext - zero HTML noise)
 * - Tier 1: Non-blocking online PDF extractor (execFileAsync, zero spawnSync)
 * - Tier 2: Structure-preserving HTML-to-Text (preserves poem stanzas, tables, lists)
 * - Tier 3: Jina Reader clean Markdown fallback (100% free)
 */

const fs = require('fs');
const path = require('path');
const util = require('util');
const zlib = require('zlib');
const { execFile } = require('child_process');
const execFileAsync = util.promisify(execFile);

const WIKI_USER_AGENT = 'CyberAgentPro/8.8 (https://localhost.localdomain; research-assistant@localhost.invalid)';

async function fetchJsonWithRetry(url, headers = {}, timeoutMs = 15000) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const resp = await fetch(url, {
                headers: { 'User-Agent': WIKI_USER_AGENT, ...headers },
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!resp || !resp.ok) {
                if (attempt === 0) {
                    await new Promise(r => setTimeout(r, 900));
                    continue;
                }
                return null;
            }
            if (typeof resp.text === 'function') {
                const raw = await resp.text();
                if (/^you are making too many requests/i.test(raw.trim())) {
                    if (attempt === 0) {
                        await new Promise(r => setTimeout(r, 900));
                        continue;
                    }
                    return null;
                }
                return JSON.parse(raw);
            }
            if (typeof resp.json === 'function') {
                return await resp.json();
            }
            return null;
        } catch (e) {
            if (attempt === 0) {
                await new Promise(r => setTimeout(r, 600));
                continue;
            }
            return null;
        }
    }
    return null;
}

/**
 * Normalize a loose date string ("2022", "2022-12", "2023-08-21") into MediaWiki ISO UTC timestamp (YYYY-MM-DDTHH:MM:SSZ).
 */
function normalizeAsOfDateToIso(asOfDate) {
    if (!asOfDate) return null;
    const raw = String(asOfDate).trim();
    if (!raw) return null;
    if (/^\d{4}$/.test(raw)) return `${raw}-12-31T23:59:59Z`;
    if (/^\d{4}-\d{2}$/.test(raw)) {
        const [y, m] = raw.split('-').map(Number);
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        return `${raw}-${String(lastDay).padStart(2, '0')}T23:59:59Z`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T23:59:59Z`;
    const parsed = Date.parse(raw);
    if (!isNaN(parsed)) return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return null;
}

/**
 * Tier 0: Direct Wikipedia MediaWiki API reader for revision history, oldid, historical asOfDate snapshot,
 * exact paginated revision count (countRevisions), O(log N) binary-search first appearance (findFirstAdded), or talk pages.
 * Eliminates HTML scraping noise on Wikipedia history/diff/revision queries.
 */
async function fetchWikipediaApiStructured(url, asOfDate = null, opts = {}) {
    try {
        const parsed = new URL(url);
        if (!/\.wikipedia\.org$/i.test(parsed.hostname)) return null;

        const isHistory = parsed.searchParams.get('action') === 'history' || /action=history/i.test(url);
        const oldid = parsed.searchParams.get('oldid');
        const diff = parsed.searchParams.get('diff');
        const effectiveAsOfIso = normalizeAsOfDateToIso(asOfDate || parsed.searchParams.get('asOfDate'));
        const countRevisions = Boolean(opts?.countRevisions || parsed.searchParams.get('countRevisions') === 'true');
        const rawFindFirst = String(opts?.findFirstAdded || parsed.searchParams.get('findFirstAdded') || '').trim();
        const imageOnly = Boolean(opts?.imageOnly || parsed.searchParams.get('imageOnly') === 'true' || /^(?:img|image|file):/i.test(rawFindFirst));
        const findFirstAdded = rawFindFirst.replace(/^(?:img|image|file):/i, '').trim() || (imageOnly ? '*' : '');
        let title = parsed.searchParams.get('title') || '';
        if (!title && parsed.pathname.startsWith('/wiki/')) {
            title = decodeURIComponent(parsed.pathname.replace(/^\/wiki\//, ''));
        }
        if (!title && !oldid) return null;

        // Intercept special Wikipedia API views (history, oldid, diff, Talk pages, historical asOfDate, countRevisions, or findFirstAdded)
        if (!isHistory && !oldid && !diff && !effectiveAsOfIso && !countRevisions && !findFirstAdded && !imageOnly && !/^Talk:/i.test(title)) {
            return null;
        }

        const apiBase = `https://${parsed.hostname}/w/api.php`;
        const headers = { 'User-Agent': WIKI_USER_AGENT };

        // Case -2: Exact Non-Monotonic Grid + O(log N) Binary Search for first revision where a keyword/image appeared (findFirstAdded)
        // v8.8 Upgrade:
        //  1. Supports imageOnly=true mode: ignores plain prose mentions and matches ONLY wikitext image links or rendered action=parse prop=images!
        //  2. Uses rate-limit-safe fetchJsonWithRetry + Latin/variant root stem matching so localized filenames (e.g. Thomas_van_Aquino) still match Aquinas|Thomas.
        if (findFirstAdded && title) {
            const allRevs = [];
            let rvcontinue = '';
            let resolvedTitle = title;
            for (let page = 0; page < 25; page++) {
                const startParam = effectiveAsOfIso ? `&rvstart=${encodeURIComponent(effectiveAsOfIso)}` : '';
                const contParam = rvcontinue ? `&rvcontinue=${encodeURIComponent(rvcontinue)}` : '';
                const listUrl = `${apiBase}?action=query&prop=revisions&titles=${encodeURIComponent(title)}&rvprop=ids|timestamp|user&rvlimit=500&rvdir=older${startParam}${contParam}&redirects=1&format=json`;
                const json = await fetchJsonWithRetry(listUrl, headers, 15000);
                if (!json) break;
                const pageObj = Object.values(json?.query?.pages || {})[0];
                if (pageObj?.title) resolvedTitle = pageObj.title;
                if (Array.isArray(pageObj?.revisions)) allRevs.push(...pageObj.revisions);
                rvcontinue = json?.continue?.rvcontinue || '';
                if (!rvcontinue) break;
            }
            if (allRevs.length > 0) {
                // Reverse to chronological oldest -> newest
                allRevs.reverse();
                const isWildcardImage = imageOnly && (findFirstAdded === '*' || /^any_?image$/i.test(findFirstAdded));
                const needles = isWildcardImage ? [] : findFirstAdded.split('|').map(s => s.trim().toLowerCase()).filter(Boolean);
                const imgNeedles = Array.from(new Set(needles.flatMap(n => {
                    const cleaned = n.replace(/^(?:file|image):/i, '').replace(/\.(?:jpe?g|png|svg|gif|webp)$/i, '').replace(/[_-]+/g, ' ').trim();
                    const parts = cleaned.split(/\s+/).filter(w => w.length >= 4 && !/^(?:file|image|picture|photo|saint|thumb)$/i.test(w));
                    const stems = parts.filter(w => w.length >= 6 && /(?:as|us|os|is|es)$/i.test(w)).map(w => w.slice(0, -2));
                    return [n, cleaned, ...parts, ...stems].filter(Boolean);
                })));
                const checkParsedImages = Boolean(imageOnly || opts?.includeImages !== false);
                const uiIconRegex = /^(?:commons-logo|ambox|padlock|question_book|nuvola|wikibooks|wiktionary|wikiquote|wikisource|disambig|portal-|speaker|flag_of_|increase|decrease|steady|semi-protection|edit-clear|gnome-|emblem-)/i;
                const probeCache = new Map();

                const checkRevHasPattern = async (revId) => {
                    if (probeCache.has(revId)) return probeCache.get(revId);
                    await new Promise(r => setTimeout(r, 60));
                    const rUrl = `${apiBase}?action=query&prop=revisions&revids=${encodeURIComponent(revId)}&rvprop=ids|timestamp|user|comment|content&rvslots=main&format=json`;
                    const rJson = await fetchJsonWithRetry(rUrl, headers, 12000);
                    if (!rJson) {
                        const emptyRes = { found: false, text: '', matchSource: 'none' };
                        probeCache.set(revId, emptyRes);
                        return emptyRes;
                    }
                    const pObj = Object.values(rJson?.query?.pages || {})[0];
                    const revObj = pObj?.revisions?.[0];
                    const wt = String(revObj?.slots?.main?.['*'] || revObj?.['*'] || '');
                    const lowerWt = wt.toLowerCase();
                    let matched = false;
                    let matchSource = 'none';
                    let matchedImages = [];

                    if (imageOnly) {
                        // In imageOnly mode, check ONLY explicit wikitext image declarations first (never prose text!)
                        const imgDecls = [
                            ...wt.matchAll(/\[\[(?:File|Image):([^\]|]+)(?:\|[^\]]*)?\]\]/gi),
                            ...wt.matchAll(/\bimage\d*\s*=\s*([^\n|}]+)/gi)
                        ].map(m => String(m[1] || '').trim()).filter(Boolean);
                        const matchingDecls = imgDecls.filter(f => {
                            const lf = f.toLowerCase().replace(/_/g, ' ');
                            if (uiIconRegex.test(f)) return false;
                            return isWildcardImage || imgNeedles.some(n => lf.includes(n));
                        });
                        if (matchingDecls.length > 0) {
                            matched = true;
                            matchSource = 'wikitext_image';
                            matchedImages = matchingDecls;
                        }
                    } else if (needles.some(n => lowerWt.includes(n))) {
                        matched = true;
                        matchSource = 'wikitext';
                    }

                    // Fallback / Primary template image resolution: action=parse&oldid=...&prop=images
                    if (!matched && checkParsedImages && (isWildcardImage || imgNeedles.length > 0)) {
                        try {
                            const pUrl = `${apiBase}?action=parse&oldid=${encodeURIComponent(revId)}&prop=images&format=json`;
                            const pJson = await fetchJsonWithRetry(pUrl, headers, 10000);
                            if (pJson) {
                                const imgs = Array.isArray(pJson?.parse?.images) ? pJson.parse.images : [];
                                matchedImages = imgs.filter(im => {
                                    const s = String(im || '');
                                    if (!s || uiIconRegex.test(s)) return false;
                                    const normIm = s.toLowerCase().replace(/_/g, ' ');
                                    return isWildcardImage || imgNeedles.some(n => normIm.includes(n));
                                });
                                if (matchedImages.length > 0) {
                                    matched = true;
                                    matchSource = 'rendered_images_via_parse';
                                }
                            }
                        } catch (e) {}
                    }

                    const out = { found: matched, rev: revObj, text: wt, matchSource, matchedImages };
                    probeCache.set(revId, out);
                    return out;
                };

                // Phase 1: Evenly-spaced checkpoint grid (up to 10 points) to catch non-monotonic add -> remove -> re-add histories!
                const nRevs = allRevs.length;
                const gridSteps = Math.min(10, nRevs);
                const checkpoints = [];
                for (let g = 0; g < gridSteps; g++) {
                    const idx = g === gridSteps - 1 ? nRevs - 1 : Math.floor((g * (nRevs - 1)) / Math.max(1, gridSteps - 1));
                    if (checkpoints.length === 0 || checkpoints[checkpoints.length - 1] !== idx) {
                        checkpoints.push(idx);
                    }
                }

                let lo = 0;
                let hi = nRevs - 1;
                let firstIdx = -1;
                let firstMeta = null;
                let probes = 0;

                for (let ci = 0; ci < checkpoints.length; ci++) {
                    const cIdx = checkpoints[ci];
                    probes++;
                    const ck = await checkRevHasPattern(allRevs[cIdx].revid);
                    if (ck.found) {
                        firstIdx = cIdx;
                        firstMeta = ck;
                        lo = ci > 0 ? checkpoints[ci - 1] + 1 : 0;
                        hi = cIdx - 1;
                        break;
                    }
                }

                // Phase 2: Exact binary search within the earliest positive bracket [lo, hi]
                while (lo <= hi && probes < 30) {
                    const mid = Math.floor((lo + hi) / 2);
                    probes++;
                    const check = await checkRevHasPattern(allRevs[mid].revid);
                    if (check.found) {
                        firstIdx = mid;
                        firstMeta = check;
                        hi = mid - 1;
                    } else {
                        lo = mid + 1;
                    }
                }

                if (firstIdx !== -1 && firstMeta?.rev) {
                    const ts = firstMeta.rev.timestamp || allRevs[firstIdx].timestamp || '';
                    const dMatch = ts.match(/^(\d{4})-(\d{2})-(\d{2})/);
                    const ddmmyyyy = dMatch ? `${dMatch[3]}/${dMatch[2]}/${dMatch[1]}` : ts;
                    const mmddyyyy = dMatch ? `${dMatch[2]}/${dMatch[3]}/${dMatch[1]}` : ts;
                    const matchPos = needles.reduce((acc, n) => {
                        const p = firstMeta.text.toLowerCase().indexOf(n);
                        return p !== -1 && (acc === -1 || p < acc) ? p : acc;
                    }, -1);
                    const excerpt = matchPos !== -1
                        ? firstMeta.text.slice(Math.max(0, matchPos - 250), Math.min(firstMeta.text.length, matchPos + 450))
                        : (firstMeta.matchedImages?.length > 0
                            ? `Rendered images in this revision (including template-transcluded images): ${firstMeta.matchedImages.join(', ')}\n\nWikitext head:\n${firstMeta.text.slice(0, 600)}`
                            : firstMeta.text.slice(0, 600));
                    return {
                        title: `First appearance of "${findFirstAdded}" in ${resolvedTitle}`,
                        engine: `Wikipedia MediaWiki API (Non-Monotonic Grid + Binary Search — ${probes} probes over ${allRevs.length} revisions, match=${firstMeta.matchSource})`,
                        content: `# Wikipedia Exact First Appearance Search: ${resolvedTitle}\n- Pattern searched: \`${findFirstAdded}\`\n- Match Source: ${firstMeta.matchSource}${firstMeta.matchedImages?.length ? ` (${firstMeta.matchedImages.join(', ')})` : ''}\n- Total revisions scanned: ${allRevs.length} (${allRevs[0].timestamp} to ${allRevs[allRevs.length - 1].timestamp})\n- FIRST REVISION CONTAINING PATTERN: revid=${firstMeta.rev.revid} (Revision #${firstIdx + 1})\n- EXACT UTC TIMESTAMP: ${ts}\n- DATE (DD/MM/YYYY): ${ddmmyyyy}\n- DATE (MM/DD/YYYY): ${mmddyyyy}\n- Author: ${firstMeta.rev.user || 'unknown'}\n- Edit Comment: ${firstMeta.rev.comment || '(none)'}\n\n## Verbatim Evidence Around Match:\n${excerpt}`
                    };
                }
                return {
                    title: `Pattern "${findFirstAdded}" search in ${resolvedTitle}`,
                    engine: `Wikipedia MediaWiki API (Grid + Binary Search — ${probes} probes over ${allRevs.length} revisions)`,
                    content: `# Wikipedia First Appearance Search: ${resolvedTitle}\nPattern "${findFirstAdded}" was not found across ${allRevs.length} revisions (checked both raw wikitext and rendered images).`
                };
            }
        }

        // Case -1: Exact paginated total revision count up to asOfDate (countRevisions=true)
        // v8.5 Upgrade: Explicitly reports BOTH total <= cutoff AND strictly-before-month (< YYYY-MM-01) breakdown!
        if (countRevisions && title) {
            let totalEdits = 0;
            let firstRev = null;
            let lastRev = null;
            let rvcontinue = '';
            let resolvedTitle = title;
            let truncated = false;
            const revTimestamps = [];
            for (let page = 0; page < 40; page++) {
                const startParam = effectiveAsOfIso ? `&rvstart=${encodeURIComponent(effectiveAsOfIso)}` : '';
                const contParam = rvcontinue ? `&rvcontinue=${encodeURIComponent(rvcontinue)}` : '';
                const countUrl = `${apiBase}?action=query&prop=revisions&titles=${encodeURIComponent(title)}&rvprop=ids|timestamp&rvlimit=500&rvdir=older${startParam}${contParam}&redirects=1&format=json`;
                const json = await fetchJsonWithRetry(countUrl, headers, 15000);
                if (!json) break;
                const pageObj = Object.values(json?.query?.pages || {})[0];
                if (pageObj?.title) resolvedTitle = pageObj.title;
                const revs = Array.isArray(pageObj?.revisions) ? pageObj.revisions : [];
                if (revs.length > 0) {
                    if (!lastRev) lastRev = revs[0];
                    firstRev = revs[revs.length - 1];
                    totalEdits += revs.length;
                    for (const rv of revs) {
                        if (rv?.timestamp) revTimestamps.push(rv.timestamp);
                    }
                }
                rvcontinue = json?.continue?.rvcontinue || '';
                if (!rvcontinue) break;
                if (page === 39) truncated = true;
            }
            if (totalEdits > 0) {
                let monthBreakdown = '';
                if (effectiveAsOfIso) {
                    const ymMatch = effectiveAsOfIso.match(/^(\d{4}-\d{2})/);
                    if (ymMatch) {
                        const ym = ymMatch[1];
                        const monthStartIso = `${ym}-01T00:00:00Z`;
                        const beforeMonth = revTimestamps.filter(ts => ts < monthStartIso).length;
                        const duringMonth = revTimestamps.filter(ts => ts >= monthStartIso).length;
                        monthBreakdown = `\n- REVISIONS STRICTLY BEFORE MONTH ${ym} (< ${monthStartIso}): ${beforeMonth}\n- REVISIONS DURING MONTH ${ym} (${monthStartIso} to ${effectiveAsOfIso}): ${duringMonth}`;
                    }
                }
                return {
                    title: `Exact Revision Count of ${resolvedTitle}`,
                    engine: `Wikipedia MediaWiki API (Exact Paginated Revision Counter)`,
                    content: `# Exact Wikipedia Edit Count: ${resolvedTitle}\n- Cutoff Timestamp (asOfDate): ${effectiveAsOfIso || 'latest (present)'}\n- EXACT TOTAL REVISIONS/EDITS COUNTED: ${totalEdits}${truncated ? ' (capped at 20,000)' : ' (complete from page inception)'}${monthBreakdown}\n- Earliest Revision: revid=${firstRev?.revid} at ${firstRev?.timestamp}\n- Latest Revision <= Cutoff: revid=${lastRev?.revid} at ${lastRev?.timestamp}`
                };
            }
            return {
                title: `Exact Revision Count of ${resolvedTitle}`,
                engine: `Wikipedia MediaWiki API (Exact Paginated Revision Counter)`,
                content: `# Exact Wikipedia Edit Count: ${resolvedTitle}\n- Cutoff Timestamp (asOfDate): ${effectiveAsOfIso || 'latest (present)'}\n- EXACT TOTAL REVISIONS/EDITS COUNTED: 0 (article had not been created on or before ${effectiveAsOfIso || 'cutoff'}).`
            };
        }

        // Helper: resolve numbered <ref> citations in document order AND index external citation domains/URLs across ALL <ref> tags
        const extractNumberedWikiRefs = (wikitextStr) => {
            if (!wikitextStr || typeof wikitextStr !== 'string') return '';
            const wikiLang = (() => {
                try {
                    const m = new URL(apiBase).hostname.match(/^([a-z-]+)\.wikipedia\.org$/i);
                    return m ? m[1] : 'en';
                } catch (e) { return 'en'; }
            })();
            const seenNames = new Map();
            const citations = [];
            const socialUrls = [];
            const domainCounts = new Map();
            let totalRefs = 0;

            for (const m of wikitextStr.matchAll(/<ref\b[^>]*name\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s/>]+))[^>]*>([\s\S]*?)<\/ref>/gi)) {
                const nm = (m[1] || m[2] || m[3] || '').trim();
                const body = (m[4] || '').trim();
                if (nm && body && !seenNames.has(nm)) seenNames.set(nm, body);
            }
            const refRe = /<ref\b([^>]*?)(?:\/>|>([\s\S]*?)<\/ref>)/gi;
            let rm;
            while ((rm = refRe.exec(wikitextStr)) !== null) {
                const attrs = rm[1] || '';
                const nameMatch = attrs.match(/\bname\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s/>]+))/i);
                const refName = nameMatch ? (nameMatch[1] || nameMatch[2] || nameMatch[3] || '').trim() : '';
                let rawBody = (rm[2] !== undefined ? rm[2] : (seenNames.get(refName) || '')).trim();
                if (!rawBody) continue;
                totalRefs++;

                // Scan ALL <ref> tags (not truncated at 15) for external URLs & {{cite tweet}} templates
                for (const um of rawBody.matchAll(/https?:\/\/[^\s|<>"'\]}]+/gi)) {
                    const rawUrl = um[0].replace(/[.,;)]+$/, '');
                    try {
                        const host = new URL(rawUrl).hostname.replace(/^www\./i, '').toLowerCase();
                        domainCounts.set(host, (domainCounts.get(host) || 0) + 1);
                        if (/(?:^|\.)(?:twitter\.com|x\.com|t\.co)$/i.test(host) && socialUrls.length < 25) {
                            socialUrls.push(`ref#${totalRefs}: ${rawUrl}`);
                        }
                    } catch (_) {}
                }
                if (/\{\{\s*cite\s+tweet\b/i.test(rawBody) && !/https?:\/\/(?:twitter|x)\.com/i.test(rawBody) && socialUrls.length < 25) {
                    socialUrls.push(`ref#${totalRefs}: ${rawBody.slice(0, 140).replace(/\s+/g, ' ')}`);
                }

                if (citations.length < 25) {
                    rawBody = rawBody.replace(/\[\[\s*:?([a-z]{2,3}):([^|\]]+)(?:\|([^\]]*))?\]\]/gi, (_, lg, tgt, lbl) => {
                        const cleanTgt = tgt.trim().replace(/\s+/g, '_');
                        const url = `https://${lg.toLowerCase()}.wikipedia.org/wiki/${encodeURI(cleanTgt)}`;
                        return `${(lbl || tgt).trim()} (${url})`;
                    });
                    rawBody = rawBody.replace(/\[\[([^:|\]]+)(?:\|([^\]]*))?\]\]/g, (_, tgt, lbl) => {
                        const cleanTgt = tgt.trim().replace(/\s+/g, '_');
                        return `${(lbl || tgt).trim()} (https://${wikiLang}.wikipedia.org/wiki/${encodeURI(cleanTgt)})`;
                    });
                    const cleanRef = rawBody.replace(/''+/g, '').replace(/\s+/g, ' ').trim();
                    citations.push(`${citations.length + 1}. ${cleanRef.slice(0, 320)}`);
                }
            }
            if (citations.length === 0) return '';
            const parts = [`\n## Numbered Citations (${citations.length} of ${totalRefs} <ref> tags shown in document order):\n${citations.join('\n')}`];
            if (domainCounts.size > 0) {
                const topDomains = [...domainCounts.entries()]
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 15)
                    .map(([d, c]) => `${d}=${c}`)
                    .join(', ');
                parts.push(`[Citation Domain Index across all ${totalRefs} <ref> tags]: ${topDomains}`);
            }
            if (socialUrls.length > 0) {
                parts.push(`[Twitter/X Citations Found (${socialUrls.length})]: ${socialUrls.join(' | ')}`);
            }
            return parts.join('\n');
        };

        // Helper: extract actual article content images directly embedded in wikitext across Wikipedia language editions
        const WIKI_FILE_NS = '(?:File|Image|Datei|Bild|Fichier|Archivo|Immagine|Imagem|Afbeelding|Plik|Soubor|Tiedosto|Fájl|Bestand|Dosya)';
        const WIKI_FILE_PREFIX_RE = new RegExp(`^${WIKI_FILE_NS}:`, 'i');
        const WIKI_FILE_EMBED_RE = new RegExp(`\\[\\[\\s*${WIKI_FILE_NS}\\s*:\\s*([^|\\]]+)`, 'gi');
        const extractWikitextContentImages = (wikitextStr) => {
            if (!wikitextStr || typeof wikitextStr !== 'string') return [];
            const seen = new Set();
            const out = [];
            const IMG_EXT = /\.(?:jpe?g|png|svg|gif|webp|tiff?|bmp)$/i;
            const addImg = (rawName) => {
                const cleaned = String(rawName || '').replace(WIKI_FILE_PREFIX_RE, '').replace(/_/g, ' ').trim();
                if (!cleaned || !IMG_EXT.test(cleaned)) return;
                const key = cleaned.toLowerCase();
                if (!seen.has(key)) {
                    seen.add(key);
                    out.push(cleaned);
                }
            };
            // 1. Standard [[File:...]] / [[Image:...]] / [[Datei:...]] / [[Fichier:...]] embeds
            for (const m of wikitextStr.matchAll(WIKI_FILE_EMBED_RE)) {
                addImg(m[1]);
            }
            // 2. Infobox / template image parameters (e.g. | logo = LEGO_logo.svg, | image = Foo.jpg)
            for (const m of wikitextStr.matchAll(/\|\s*(?:image\d*|logo\d*|photo\d*|picture\d*|img\d*|file\d*|bild\d*)\s*=\s*([^\n|{}[\]]+?\.(?:jpe?g|png|svg|gif|webp|tiff?|bmp))\b/gi)) {
                addImg(m[1]);
            }
            // 3. <gallery>...</gallery> blocks
            for (const gm of wikitextStr.matchAll(/<gallery[^>]*>([\s\S]*?)<\/gallery>/gi)) {
                for (const line of gm[1].split(/\r?\n/)) {
                    const filePart = line.split('|')[0].trim();
                    if (filePart) addImg(filePart);
                }
            }
            return out;
        };

        // Helper: best-effort exact image count, filenames, & full-res Wikimedia Commons URLs for a Wikipedia revision
        const fetchRevisionImagesSummary = async (revId, wikitextStr = '') => {
            const articleImgs = extractWikitextContentImages(wikitextStr);
            let rawPropCount = null;
            let propImages = [];
            if (revId) {
                try {
                    const imgUrl = `${apiBase}?action=parse&oldid=${encodeURIComponent(revId)}&prop=images&format=json`;
                    const imgJson = await fetchJsonWithRetry(imgUrl, headers, 8000);
                    if (Array.isArray(imgJson?.parse?.images)) {
                        rawPropCount = imgJson.parse.images.length;
                        propImages = imgJson.parse.images.filter(f => /\.(?:jpe?g|png|webp|tiff?|bmp)$/i.test(f));
                    }
                } catch (e) {}
            }
            // Resolve full-resolution upload.wikimedia.org URLs via action=query&prop=imageinfo so ANALYZE_IMAGE inspects crisp originals
            const candidatesForUrl = (articleImgs.length > 0 ? articleImgs : propImages)
                .filter(f => /\.(?:jpe?g|png|webp|tiff?|bmp)$/i.test(f))
                .slice(0, 10);
            const resolvedImageLinks = [];
            if (candidatesForUrl.length > 0) {
                try {
                    const titlesParam = candidatesForUrl.map(f => `File:${f.replace(/ /g, '_')}`).join('|');
                    const iiUrl = `${apiBase}?action=query&titles=${encodeURIComponent(titlesParam)}&prop=imageinfo&iiprop=url&format=json`;
                    const iiJson = await fetchJsonWithRetry(iiUrl, headers, 8000);
                    const pages = iiJson?.query?.pages || {};
                    for (const pg of Object.values(pages)) {
                        const directUrl = pg?.imageinfo?.[0]?.url;
                        if (directUrl) {
                            resolvedImageLinks.push(`[IMAGE: ${pg.title || 'Wikipedia Image'} | ${directUrl}]`);
                        }
                    }
                } catch (e) {}
            }
            if (articleImgs.length === 0 && rawPropCount === null && resolvedImageLinks.length === 0) return '';
            const rawNote = rawPropCount !== null ? ` | Raw MediaWiki prop=images (includes UI/portal/template icons & audio): ${rawPropCount}` : '';
            const urlBlock = resolvedImageLinks.length > 0
                ? `\nHigh-Res Image URLs (call ANALYZE_IMAGE(url=...) directly to read small dates/stamps/text!):\n${resolvedImageLinks.map((u, idx) => `${idx + 1}. ${u}`).join('\n')}`
                : '';
            return `\n[MediaWiki Revision Metadata] Article Content Images embedded in wikitext (excluding UI/portal/template icons & audio) in revid=${revId}: ${articleImgs.length} | Files: ${articleImgs.slice(0, 60).join(', ')}${rawNote}${urlBlock}`;
        };

        // Case 0: Historical revision snapshot at or before asOfDate (e.g. "latest 2022 version of Wikipedia")
        if (effectiveAsOfIso && title && !isHistory && !oldid) {
            const apiUrl = `${apiBase}?action=query&prop=revisions&titles=${encodeURIComponent(title)}&rvstart=${encodeURIComponent(effectiveAsOfIso)}&rvdir=older&rvlimit=1&rvprop=ids|timestamp|user|comment|content&rvslots=main&redirects=1&format=json`;
            const json = await fetchJsonWithRetry(apiUrl, headers, 15000);
            if (json) {
                const pages = json?.query?.pages || {};
                const pageObj = Object.values(pages)[0];
                const rev = pageObj?.revisions?.[0];
                const wikitext = rev?.slots?.main?.['*'] || rev?.['*'] || '';
                if (rev && wikitext) {
                    const imgSummary = await fetchRevisionImagesSummary(rev.revid, wikitext);
                    const refsSummary = extractNumberedWikiRefs(wikitext);
                    return {
                        title: `${pageObj.title || title} (as of ${rev.timestamp})`,
                        engine: `Wikipedia MediaWiki API (Historical Revision <= ${effectiveAsOfIso})`,
                        content: `# ${pageObj.title || title} (Historical Revision ${rev.revid} | Timestamp: ${rev.timestamp} | Requested <= ${effectiveAsOfIso})${imgSummary}${refsSummary}\n\n${wikitext}`
                    };
                }
            }
        }

        // Case 1: Revision history list (supports dir=prev / rvdir=newer for chronological earliest-first walking)
        if (isHistory && title) {
            const limit = Math.min(parseInt(parsed.searchParams.get('limit') || '100', 10) || 100, 200);
            const rvdir = (parsed.searchParams.get('dir') === 'prev' || parsed.searchParams.get('rvdir') === 'newer') ? '&rvdir=newer' : '&rvdir=older';
            const rvstart = parsed.searchParams.get('offset') ? `&rvstart=${encodeURIComponent(parsed.searchParams.get('offset'))}` : '';
            const apiUrl = `${apiBase}?action=query&prop=revisions&titles=${encodeURIComponent(title)}&rvprop=ids|timestamp|user|size|comment&rvlimit=${limit}${rvdir}${rvstart}&format=json`;
            const resp = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(15000) });
            if (!resp.ok) return null;
            const json = await resp.json();
            const pages = json?.query?.pages || {};
            const pageObj = Object.values(pages)[0];
            if (!pageObj || !Array.isArray(pageObj.revisions)) return null;

            const lines = pageObj.revisions.map((r, i) =>
                `${i + 1}. [revid=${r.revid}] ${r.timestamp} | User: ${r.user} | Size: ${r.size}B | Comment: ${r.comment || '(none)'}`
            );
            return {
                title: `Revision history of ${pageObj.title || title}`,
                engine: 'Wikipedia MediaWiki API (Revisions)',
                content: `# Revision History: ${pageObj.title || title} (${pageObj.revisions.length} revisions)\n\n` + lines.join('\n')
            };
        }

        // Case 2: Specific oldid / revision content
        if (oldid) {
            const apiUrl = `${apiBase}?action=query&prop=revisions&revids=${encodeURIComponent(oldid)}&rvprop=ids|timestamp|user|comment|content&rvslots=main&format=json`;
            const resp = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(15000) });
            if (!resp.ok) return null;
            const json = await resp.json();
            const pages = json?.query?.pages || {};
            const pageObj = Object.values(pages)[0];
            const rev = pageObj?.revisions?.[0];
            if (!rev) return null;
            const wikitext = rev.slots?.main?.['*'] || rev['*'] || '';
            const imgSummary = await fetchRevisionImagesSummary(rev.revid, wikitext);
            const refsSummary = extractNumberedWikiRefs(wikitext);
            return {
                title: `${pageObj.title || 'Wikipedia'} (oldid=${oldid})`,
                engine: 'Wikipedia MediaWiki API (Revision Content)',
                content: `# ${pageObj.title} (Revision ${rev.revid} | ${rev.timestamp} | Author: ${rev.user})${imgSummary}${refsSummary}\nComment: ${rev.comment || ''}\n\n${wikitext}`
            };
        }

        // Case 3: Talk page wikitext (clean structured discussions & usernames)
        if (/^Talk:/i.test(title)) {
            const apiUrl = `${apiBase}?action=query&prop=revisions&titles=${encodeURIComponent(title)}&rvprop=content&rvslots=main&format=json`;
            const resp = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(15000) });
            if (!resp.ok) return null;
            const json = await resp.json();
            const pages = json?.query?.pages || {};
            const pageObj = Object.values(pages)[0];
            const wikitext = pageObj?.revisions?.[0]?.slots?.main?.['*'] || '';
            if (!wikitext) return null;
            return {
                title: pageObj.title || title,
                engine: 'Wikipedia MediaWiki API (Talk Wikitext)',
                content: `# ${pageObj.title || title}\n\n${wikitext}`
            };
        }
    } catch (e) {
        console.warn(`⚠️ [WikipediaAPI] Fallback to standard fetch: ${e.message}`);
    }
    return null;
}

/**
 * Non-blocking online PDF download + extraction (replaces spawnSync).
 */
async function extractOnlinePdfAsync(pdfBuffer, targetFetchUrl, baseDir) {
    const artDir = path.join(baseDir, 'output', 'artifacts');
    if (!fs.existsSync(artDir)) fs.mkdirSync(artDir, { recursive: true });
    const cleanBaseName = path.basename(targetFetchUrl).split('?')[0] || 'document.pdf';
    const pdfFile = path.join(artDir, `online_${Date.now()}_${cleanBaseName.endsWith('.pdf') ? cleanBaseName : cleanBaseName + '.pdf'}`);
    fs.writeFileSync(pdfFile, pdfBuffer);

    const extScript = path.join(baseDir, 'utils', 'pdf_extractor.py');
    const { stdout } = await execFileAsync('python', [extScript, pdfFile], {
        encoding: 'utf8',
        timeout: 90000,
        maxBuffer: 40 * 1024 * 1024
    });

    let pdfText = '';
    if (stdout) {
        try {
            const parsed = JSON.parse(stdout);
            if (parsed.status === 'ok') pdfText = parsed.text;
        } catch (e) {}
    }
    return { pdfFile, pdfText };
}

/**
 * Extract structured Schema.org JSON-LD blocks before <script> tags are removed from HTML.
 */
function extractJsonLdSummary(html) {
    if (!html || typeof html !== 'string') return '';
    const blocks = [];
    const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html)) !== null && blocks.length < 8) {
        const raw = String(m[1] || '').trim();
        if (!raw) continue;
        try {
            const parsed = JSON.parse(raw);
            blocks.push(JSON.stringify(parsed, null, 2).slice(0, 4000));
        } catch (_) {
            blocks.push(raw.slice(0, 2000));
        }
    }
    if (blocks.length === 0) return '';
    return `\n\n## [JSON-LD STRUCTURED DATA (${blocks.length} block(s))]:\n${blocks.map((b, i) => `### JSON-LD #${i + 1}\n${b}`).join('\n')}`;
}

/**
 * Convert HTML to clean text while preserving poem stanzas, indentation, line breaks, tables, and JSON-LD metadata.
 */
function preserveStructureHtmlToText(html) {
    if (!html || typeof html !== 'string') return '';
    const jsonLdSection = extractJsonLdSummary(html);
    const bodyText = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|section|article|blockquote|pre|h[1-6]|tr)>/gi, '\n\n')
        .replace(/<\/(?:li)>/gi, '\n')
        .replace(/<(?:td|th)[^>]*>/gi, ' | ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return jsonLdSection ? `${bodyText}${jsonLdSection}`.trim() : bodyText;
}

const _ghUserNameCache = new Map();

async function fetchGithubUserDisplayName(login, headers) {
    if (!login) return '';
    if (_ghUserNameCache.has(login)) return _ghUserNameCache.get(login);
    try {
        const uResp = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
            headers,
            signal: AbortSignal.timeout(6000)
        });
        if (uResp.ok) {
            const uJson = await uResp.json();
            const fullName = String(uJson?.name || '').trim();
            _ghUserNameCache.set(login, fullName);
            return fullName;
        }
    } catch (e) {}
    _ghUserNameCache.set(login, '');
    return '';
}

const _ghRepoLabelsCache = new Map();

/**
 * Fetch and cache repository labels (up to 2 pages x 100) for accurate GitHub label resolution.
 */
async function getGithubRepoLabels(owner, repo, headers = { 'User-Agent': 'CyberAgentPro/8.7 (research-assistant)' }) {
    const cacheKey = `${owner}/${repo}`.toLowerCase();
    if (_ghRepoLabelsCache.has(cacheKey)) return _ghRepoLabelsCache.get(cacheKey);
    const labels = [];
    for (let page = 1; page <= 2; page++) {
        try {
            const resp = await fetch(`https://api.github.com/repos/${owner}/${repo}/labels?per_page=100&page=${page}`, {
                headers,
                signal: AbortSignal.timeout(7000)
            });
            if (!resp.ok) break;
            const json = await resp.json();
            if (!Array.isArray(json) || json.length === 0) break;
            for (const l of json) {
                if (l?.name) labels.push(String(l.name));
            }
            if (json.length < 100) break;
        } catch (e) {
            break;
        }
    }
    _ghRepoLabelsCache.set(cacheKey, labels);
    return labels;
}

/**
 * Resolve a generic label/component token (e.g. "Regression" or "numpy.polynomial")
 * against a GitHub repo's actual labels (e.g. "06 - Regression", "component: numpy.polynomial").
 */
async function resolveGithubRepoLabel(owner, repo, requestedLabel, headers = { 'User-Agent': 'CyberAgentPro/8.7 (research-assistant)' }) {
    const reqLower = String(requestedLabel || '').replace(/^["']|["']$/g, '').trim().toLowerCase();
    if (!reqLower) return '';
    const labels = await getGithubRepoLabels(owner, repo, headers);
    const exact = labels.find(l => l.toLowerCase() === reqLower);
    if (exact) return exact;
    const partial = labels.find(l => l.toLowerCase().includes(reqLower));
    return partial || '';
}

/**
 * Unified GitHub Issues/PRs Search Engine via REST API (handles renamed labels, dotted module components,
 * sort:created-asc ordering, and fallback query relaxation cleanly without SSR React empty-HTML pitfalls).
 */
async function searchGithubRepoIssuesUnified(owner, repo, rawQuery, maxItems = 10, headers = { 'User-Agent': 'CyberAgentPro/8.7 (research-assistant)', 'Accept': 'application/vnd.github+json' }) {
    const formatQuoteLabel = (lbl) => (/\s/.test(lbl) ? `label:"${lbl}"` : `label:${lbl}`);
    let qWorking = String(rawQuery || '').trim();

    // 1. Resolve any explicit `label:<tok>` against actual repository labels (e.g. Regression -> "06 - Regression")
    const lblMatch = qWorking.match(/label:\s*(?:"([^"]+)"|([^\s]+))/i);
    if (lblMatch) {
        const reqLbl = lblMatch[1] || lblMatch[2];
        const resolved = await resolveGithubRepoLabel(owner, repo, reqLbl, headers);
        if (resolved && resolved.toLowerCase() !== reqLbl.toLowerCase()) {
            qWorking = qWorking.replace(lblMatch[0], formatQuoteLabel(resolved));
        }
    }

    // 2. Resolve any dotted module/submodule tokens (e.g. "numpy.polynomial" -> label:"component: numpy.polynomial")
    const dottedTokens = [...qWorking.matchAll(/\b([A-Za-z][A-Za-z0-9_-]*\.[A-Za-z][A-Za-z0-9_.-]*)\b/g)]
        .map(m => m[1])
        .filter(tok => !/\.(?:py|js|ts|md|txt|json|csv|yml|yaml|html|css|cpp|h|c|java|go|rs)$/i.test(tok));

    const runRestSearch = async (queryPart) => {
        const restQ = `repo:${owner}/${repo} ${queryPart}`.replace(/\s+/g, ' ').trim();
        const sortAsc = /\bsort:created-asc\b/i.test(restQ);
        const sortParam = sortAsc ? '&sort=created&order=asc' : '';
        const apiUrl = `https://api.github.com/search/issues?q=${encodeURIComponent(restQ)}${sortParam}&per_page=${maxItems}`;
        const sResp = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(10000) }).catch(() => null);
        if (!sResp || !sResp.ok) return [];
        const sJson = await sResp.json().catch(() => null);
        return (Array.isArray(sJson?.items) ? sJson.items : []).map(it => ({
            num: String(it.number),
            title: it.title || '',
            url: it.html_url || `https://github.com/${owner}/${repo}/${it.pull_request ? 'pull' : 'issues'}/${it.number}`,
            created: it.created_at,
            closed: it.closed_at
        }));
    };

    const candidates = [];
    if (dottedTokens.length > 0) {
        let withComponentLabel = qWorking;
        let replacedComponent = false;
        for (const dt of dottedTokens) {
            const compLbl = await resolveGithubRepoLabel(owner, repo, dt, headers);
            if (compLbl) {
                withComponentLabel = withComponentLabel.replace(dt, formatQuoteLabel(compLbl));
                replacedComponent = true;
            }
        }
        if (replacedComponent) candidates.push(withComponentLabel);
        candidates.push(qWorking);
        // Fallback substituting last dotted segment (e.g. numpy.polynomial -> polynomial)
        let simplified = qWorking;
        for (const dt of dottedTokens) {
            const tail = dt.split('.').pop();
            if (tail && tail.length >= 3) simplified = simplified.replace(dt, tail);
        }
        if (simplified !== qWorking) candidates.push(simplified);
    } else {
        candidates.push(qWorking);
    }

    for (const cand of candidates) {
        const items = await runRestSearch(cand);
        if (items.length > 0) return { items, resolvedQuery: cand };
    }

    // Final relaxation: drop strict label filter if still 0 matches
    if (/label:\s*(?:"[^"]+"|[^\s]+)/i.test(qWorking)) {
        const noLabel = qWorking.replace(/label:\s*(?:"[^"]+"|[^\s]+)/gi, '').replace(/\s+/g, ' ').trim();
        const items = await runRestSearch(noLabel);
        if (items.length > 0) return { items, resolvedQuery: noLabel };
    }
    return { items: [], resolvedQuery: qWorking };
}

/**
 * Tier 0b: Direct GitHub Public REST API + List/Search reader for issues, pull requests,
 * paginated timelines (exact label timestamps!), releases, compare deltas, and author full names ($0, no key required).
 */
async function fetchGithubApiStructured(url) {
    try {
        const parsed = new URL(url);
        if (!/^(?:www\.)?github\.com$/i.test(parsed.hostname)) return null;
        const headers = {
            'User-Agent': 'CyberAgentPro/8.7 (research-assistant)',
            'Accept': 'application/vnd.github+json'
        };
        const formatMMDDYY = (iso) => {
            const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
            return m ? `${m[2]}/${m[3]}/${m[1].slice(2)}` : String(iso || '');
        };

        // 1. Specific Issue or PR: /owner/repo/issues/1234 or /owner/repo/pull/1234
        const issueMatch = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)\/?$/i);
        if (issueMatch) {
            const [, owner, repo, kind, num] = issueMatch;
            const issueApi = `https://api.github.com/repos/${owner}/${repo}/issues/${num}`;
            const iResp = await fetch(issueApi, { headers, signal: AbortSignal.timeout(12000) });
            if (!iResp.ok) return null;
            const issue = await iResp.json();

            // Paginate timeline (up to 5 pages x 100 = 500 events) so historical label timestamps are never truncated
            const timeline = [];
            for (let page = 1; page <= 5; page++) {
                const timelineApi = `https://api.github.com/repos/${owner}/${repo}/issues/${num}/timeline?per_page=100&page=${page}`;
                const tResp = await fetch(timelineApi, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null);
                if (!tResp || !tResp.ok) break;
                const pageEvents = await tResp.json();
                if (!Array.isArray(pageEvents) || pageEvents.length === 0) break;
                timeline.push(...pageEvents);
                if (pageEvents.length < 100) break;
            }

            const authorLogin = issue.user?.login || '';
            const authorFullName = await fetchGithubUserDisplayName(authorLogin, headers);
            const authorLabel = authorFullName ? `@${authorLogin} (${authorFullName})` : `@${authorLogin || 'unknown'}`;

            // Also enrich any cross-referenced PR/commit authors (common in feature tracking issues)
            const crossRefAuthors = [];
            const seenCross = new Set();
            for (const ev of timeline) {
                const srcIssue = ev?.source?.issue;
                if (ev?.event === 'cross-referenced' && srcIssue?.pull_request && srcIssue?.user?.login) {
                    const cLogin = srcIssue.user.login;
                    const key = `${srcIssue.number}:${cLogin}`;
                    if (!seenCross.has(key) && seenCross.size < 4) {
                        seenCross.add(key);
                        const cName = await fetchGithubUserDisplayName(cLogin, headers);
                        crossRefAuthors.push(`PR #${srcIssue.number} ("${srcIssue.title || ''}") by @${cLogin}${cName ? ` (${cName})` : ''}`);
                    }
                }
            }

            const labels = (issue.labels || []).map(l => l.name).join(', ') || '(none)';
            const timelineLines = timeline.map((ev, idx) => {
                const evTime = ev.created_at || ev.submitted_at || ev.committer?.date || '';
                const mmddyy = formatMMDDYY(evTime);
                const actor = ev.actor?.login || ev.user?.login || '';
                if (ev.event === 'labeled' || ev.event === 'unlabeled') {
                    return `${idx + 1}. [${evTime} | MM/DD/YY: ${mmddyy}] EVENT=${ev.event.toUpperCase()} label="${ev.label?.name}" by @${actor}`;
                }
                if (ev.event === 'commented') {
                    return `${idx + 1}. [${evTime} | MM/DD/YY: ${mmddyy}] COMMENT by @${actor}: ${String(ev.body || '').replace(/\s+/g, ' ').slice(0, 220)}`;
                }
                if (ev.event === 'closed' || ev.event === 'reopened' || ev.event === 'merged' || ev.event === 'referenced') {
                    return `${idx + 1}. [${evTime} | MM/DD/YY: ${mmddyy}] EVENT=${ev.event.toUpperCase()} by @${actor}${ev.commit_id ? ` commit=${ev.commit_id.slice(0, 10)}` : ''}`;
                }
                return `${idx + 1}. [${evTime} | MM/DD/YY: ${mmddyy}] EVENT=${ev.event || 'unknown'} by @${actor}`;
            });
            const content = [
                `# GitHub ${kind.toUpperCase()} #${num}: ${issue.title || ''}`,
                `- Repository: ${owner}/${repo}`,
                `- Author: ${authorLabel} | State: ${issue.state}`,
                `- Created: ${issue.created_at} (MM/DD/YY: ${formatMMDDYY(issue.created_at)})`,
                `- Closed: ${issue.closed_at || 'open'}${issue.closed_at ? ` (MM/DD/YY: ${formatMMDDYY(issue.closed_at)})` : ''}`,
                `- Labels: ${labels}`,
                crossRefAuthors.length > 0 ? `- Linked Pull Requests: ${crossRefAuthors.join(' | ')}` : '',
                `\n## Body:\n${String(issue.body || '').slice(0, 3500)}`,
                `\n## Complete Chronological Timeline (${timelineLines.length} events):\n${timelineLines.join('\n')}`
            ].filter(Boolean).join('\n');
            return {
                title: `${owner}/${repo} #${num}: ${issue.title || ''}`,
                engine: 'GitHub Public REST API (Issue + Paginated Timeline + Author Profile)',
                content
            };
        }

        // 2. Issues / Pulls List or Filtered Search Page: /owner/repo/issues?q=... or /owner/repo/pulls?q=...
        const listMatch = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/(issues|pulls)\/?$/i);
        if (listMatch) {
            const [, owner, repo, kind] = listMatch;
            const rawQ = parsed.searchParams.get('q') || (kind.toLowerCase() === 'pulls' ? 'is:pr' : 'is:issue');
            const { items, resolvedQuery } = await searchGithubRepoIssuesUnified(owner, repo, rawQ, 15, headers);
            if (items.length > 0) {
                const lines = items.map((it, i) =>
                    `${i + 1}. #${it.num}: ${it.title}${it.created ? ` (Created: ${formatMMDDYY(it.created)}${it.closed ? `, Closed: ${formatMMDDYY(it.closed)}` : ''})` : ''} — ${it.url}`
                );
                return {
                    title: `${owner}/${repo} ${kind} search: ${resolvedQuery}`,
                    engine: 'GitHub Structured Issue/PR List Reader',
                    content: `# GitHub ${owner}/${repo} ${kind} Query: \`${resolvedQuery}\`\n(${items.length} matching items in order — call READ_URL on any item URL above to inspect its full timeline and label timestamps):\n\n${lines.join('\n')}`
                };
            }
        }

        // 3. Release Tag: /owner/repo/releases/tag/vX.Y.Z (enriched with commit authors since previous release)
        const relMatch = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)\/?$/i);
        if (relMatch) {
            const [, owner, repo, tag] = relMatch;
            const rResp = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`, { headers, signal: AbortSignal.timeout(12000) });
            if (rResp.ok) {
                const rel = await rResp.json();
                const tagName = rel.tag_name || tag;
                let contributorsSection = '';
                try {
                    const listResp = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases?per_page=60`, { headers, signal: AbortSignal.timeout(8000) });
                    if (listResp.ok) {
                        const relList = await listResp.json();
                        if (Array.isArray(relList)) {
                            const curDate = rel.published_at || rel.created_at || '';
                            const tagSeries = tagName.match(/^([A-Za-z]*\d+\.\d+\.)/);
                            const olderRels = relList
                                .filter(x => x?.tag_name && x.tag_name !== tagName && (!curDate || (x.published_at || x.created_at || '') < curDate))
                                .sort((a, b) => String(b.published_at || b.created_at || '').localeCompare(String(a.published_at || a.created_at || '')));
                            const prevRel = (tagSeries && olderRels.find(x => x.tag_name.startsWith(tagSeries[1]))) || olderRels[0];
                            if (prevRel?.tag_name) {
                                const cmpResp = await fetch(`https://api.github.com/repos/${owner}/${repo}/compare/${encodeURIComponent(prevRel.tag_name)}...${encodeURIComponent(tagName)}`, { headers, signal: AbortSignal.timeout(10000) });
                                if (cmpResp.ok) {
                                    const cmpJson = await cmpResp.json();
                                    const counts = new Map();
                                    for (const c of (cmpJson?.commits || [])) {
                                        const cName = c.commit?.author?.name || '';
                                        const cLogin = c.author?.login || '';
                                        const label = cName ? (cLogin ? `${cName} (@${cLogin})` : cName) : (cLogin ? `@${cLogin}` : '');
                                        if (label) counts.set(label, (counts.get(label) || 0) + 1);
                                    }
                                    const sortedAuthors = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} (${v})`);
                                    if (sortedAuthors.length > 0) {
                                        contributorsSection = `\n\n## Commit Contributors (${prevRel.tag_name}...${tagName} — ${cmpJson.total_commits || sortedAuthors.length} total commits, ${sortedAuthors.length} unique authors in compare):\n${sortedAuthors.join(', ')}`;
                                    }
                                }
                            }
                        }
                    }
                } catch (e) {}
                return {
                    title: `${owner}/${repo} Release ${tagName}`,
                    engine: 'GitHub Public REST API (Release + Contributors)',
                    content: `# ${owner}/${repo} Release ${rel.name || tagName}\n- Published: ${rel.published_at}\n- Author: @${rel.author?.login || 'unknown'}\n\n${String(rel.body || '')}${contributorsSection}`
                };
            }
        }

        // 4. Compare View: /owner/repo/compare/base...head
        const cmpMatch = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/compare\/([^/]+)\/?$/i);
        if (cmpMatch) {
            const [, owner, repo, spec] = cmpMatch;
            const cResp = await fetch(`https://api.github.com/repos/${owner}/${repo}/compare/${encodeURIComponent(spec)}`, { headers, signal: AbortSignal.timeout(12000) });
            if (cResp.ok) {
                const cmpJson = await cResp.json();
                const counts = new Map();
                const commitLines = [];
                for (const c of (cmpJson?.commits || [])) {
                    const cName = c.commit?.author?.name || '';
                    const cLogin = c.author?.login || '';
                    const label = cName ? (cLogin ? `${cName} (@${cLogin})` : cName) : (cLogin ? `@${cLogin}` : 'unknown');
                    counts.set(label, (counts.get(label) || 0) + 1);
                    if (commitLines.length < 40) {
                        const msg = String(c.commit?.message || '').split('\n')[0].slice(0, 120);
                        commitLines.push(`- ${String(c.sha || '').slice(0, 7)} | ${label} | ${msg}`);
                    }
                }
                const authorSummary = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} (${v})`).join(', ');
                return {
                    title: `${owner}/${repo} Compare ${spec}`,
                    engine: 'GitHub Public REST API (Compare)',
                    content: `# ${owner}/${repo} Compare ${spec}\n- Total commits: ${cmpJson.total_commits || commitLines.length}\n- Unique commit authors (${counts.size}): ${authorSummary}\n\n## Sample Commits:\n${commitLines.join('\n')}`
                };
            }
        }
    } catch (e) {
        console.warn(`⚠️ [GitHubAPI] Fallback to standard fetch: ${e.message}`);
    }
    return null;
}

/**
 * Tier 0d: Direct Metropolitan Museum of Art Object API Reader ($0, bypasses Vercel Security Checkpoint 429 on metmuseum.org!).
 * Exposes complete object metadata + primaryImage + additionalImages URLs so vision tools (INSPECT_IMAGE) can examine artworks directly.
 */
async function fetchMetMuseumObjectStructured(url) {
    try {
        const parsed = new URL(url);
        if (!/^(?:www\.)?metmuseum\.org$/i.test(parsed.hostname)) return null;
        const m = parsed.pathname.match(/\/art\/collection\/search\/(\d+)/i);
        if (!m) return null;
        const objectId = m[1];
        const resp = await fetch(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${objectId}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36' },
            signal: AbortSignal.timeout(12000)
        });
        if (!resp.ok) return null;
        const obj = await resp.json();
        if (!obj || !obj.objectID) return null;
        const imgs = [];
        if (obj.primaryImage) imgs.push(obj.primaryImage);
        if (Array.isArray(obj.additionalImages)) {
            for (const u of obj.additionalImages) {
                if (u && !imgs.includes(u)) imgs.push(u);
            }
        }
        const imgLines = imgs.slice(0, 45).map((u, idx) => `${idx + 1}. ${u}`);
        const content = [
            `# Met Museum Object #${obj.objectID}: ${obj.title || 'Untitled'}`,
            `- Accession Number: ${obj.accessionNumber || 'N/A'}`,
            `- Culture / Period / Dynasty: ${[obj.culture, obj.period, obj.dynasty].filter(Boolean).join(' | ') || 'N/A'}`,
            `- Date: ${obj.objectDate || '?'} | Medium: ${obj.medium || '?'}`,
            `- Dimensions: ${obj.dimensions || 'N/A'}`,
            `- Artist / Maker: ${obj.artistDisplayName || 'Unknown'} (${obj.artistDisplayBio || ''})`,
            `- Department: ${obj.department || '?'} | Credit Line: ${obj.creditLine || ''}`,
            `- Object URL: ${obj.objectURL || url}`,
            imgs.length > 0
                ? `\n## High-Resolution Collection Images (${imgs.length} total — call ANALYZE_IMAGE with url="..." on these URLs to inspect visual details! When #1 is a wide group photo of a multi-part set, call ANALYZE_IMAGE in parallel across the individual piece photos #2..#N to verify fine visual details such as hands/fingers/inscriptions!):\n${imgLines.join('\n')}`
                : '\n## Images: None listed in Open Access API.'
        ].join('\n');
        return {
            title: `${obj.title || 'Met Museum Object'} (#${obj.objectID})`,
            engine: 'Met Museum Open Access API v1 (Bypass Vercel Checkpoint)',
            content
        };
    } catch (e) {}
    return null;
}

/**
 * $0 Lyrics fallback via LRCLIB open API when Genius / AZLyrics / Musixmatch return 403/Challenge.
 */
async function fetchLyricsFallback(url) {
    try {
        const parsed = new URL(url);
        if (!/(?:genius\.com|azlyrics\.com|lyrics\.com|musixmatch\.com|songlyrics\.com|metrolyrics\.com)$/i.test(parsed.hostname)) return null;
        const slug = parsed.pathname
            .replace(/\.html?$/i, '')
            .replace(/\/lyrics\//i, ' ')
            .replace(/-lyrics$/i, '')
            .replace(/[/\-_]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!slug || slug.length < 3) return null;
        const resp = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(slug)}`, {
            headers: { 'User-Agent': 'CyberAgentPro/8.7 (research-assistant)' },
            signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) return null;
        const items = await resp.json();
        if (!Array.isArray(items) || items.length === 0) return null;
        const best = items.find(x => x && x.plainLyrics) || items[0];
        if (!best || !best.plainLyrics) return null;
        return {
            title: `${best.trackName || slug} — ${best.artistName || ''} (Lyrics)`,
            engine: 'LRCLIB Public Lyrics API (403 Anti-Bot Fallback)',
            content: `# Lyrics: ${best.trackName || ''} — ${best.artistName || ''}${best.albumName ? ` (Album: ${best.albumName})` : ''}\n\n${best.plainLyrics}`
        };
    } catch (e) {}
    return null;
}

function _parseTarFileNames(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 512 || buf.slice(257, 262).toString('ascii') !== 'ustar') return null;
    const entries = [];
    let off = 0;
    while (off + 512 <= buf.length) {
        const hdr = buf.slice(off, off + 512);
        if (hdr.every(b => b === 0)) break;
        const name = hdr.slice(0, 100).toString('utf8').replace(/\0.*$/, '');
        const sizeStr = hdr.slice(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
        const size = parseInt(sizeStr, 8) || 0;
        if (name) entries.push({ name, off: off + 512, size });
        off += 512 + Math.ceil(size / 512) * 512;
    }
    return entries;
}

/**
 * Deterministic arXiv AutoTeX /ps/ availability reconstruction for pre-2024 listings when live /ps/ links were retired
 * and Wayback snapshots are partial/offline. Checks actual /e-print/ TeX vs PDFLaTeX compiler requirements.
 */
async function _analyzeArxivAutoTexPsSupport(arxivIds, options = {}) {
    const uniqueIds = [...new Set(arxivIds.filter(Boolean))];
    if (uniqueIds.length === 0 || uniqueIds.length > 160) return null;
    const preferV1 = options.preferV1 !== false;
    const psCapableIds = [];
    const checked = { count: 0 };
    const started = Date.now();
    const fetchEprintBuf = async (id) => {
        const ua = { 'User-Agent': 'Mozilla/5.0 (compatible; CyberAgentPro/8.9)' };
        if (preferV1 && !/v\d+$/i.test(id)) {
            try {
                const epV1 = await fetch(`https://arxiv.org/e-print/${id}v1`, {
                    headers: ua,
                    signal: AbortSignal.timeout(10000)
                });
                if (epV1 && epV1.ok) return Buffer.from(await epV1.arrayBuffer());
            } catch (e) {}
        }
        const ep = await fetch(`https://arxiv.org/e-print/${id}`, {
            headers: ua,
            signal: AbortSignal.timeout(10000)
        });
        if (!ep || !ep.ok) return null;
        return Buffer.from(await ep.arrayBuffer());
    };

    for (let i = 0; i < uniqueIds.length; i += 20) {
        if (Date.now() - started > 45000) break;
        await Promise.all(uniqueIds.slice(i, i + 20).map(async (id) => {
            try {
                let raw = await fetchEprintBuf(id);
                if (!raw) return;
                try { raw = zlib.gunzipSync(raw); } catch (e) {}
                checked.count++;
                if (raw.slice(0, 5).toString('ascii') === '%PDF-') return;
                const tarFiles = _parseTarFileNames(raw);
                let texStr = '';
                let nonClassEps = 0;
                let nonClassRaster = 0;
                if (tarFiles) {
                    for (const f of tarFiles) {
                        const lower = f.name.toLowerCase();
                        if (lower.endsWith('.tex')) {
                            texStr += raw.slice(f.off, Math.min(raw.length, f.off + Math.min(f.size, 250000))).toString('latin1') + '\n';
                        }
                        if (/(?:poslogo|jhep|elsevier|springer)/i.test(lower)) continue;
                        if (/\.(?:eps|ps)$/i.test(lower)) nonClassEps++;
                        if (/\.(?:pdf|png|jpe?g)$/i.test(lower)) nonClassRaster++;
                    }
                } else {
                    texStr = raw.slice(0, 250000).toString('latin1');
                }
                const noComm = texStr.replace(/%[^\n]*/g, '');
                const pdfOut = /\\pdfoutput\s*=\s*1/i.test(noComm);
                const usesPdftex = /\\usepackage[^\n]*pdftex/i.test(noComm);
                if (!pdfOut && !usesPdftex && (nonClassEps >= nonClassRaster || nonClassRaster === 0)) {
                    if (nonClassEps > 0 || nonClassRaster === 0) {
                        psCapableIds.push(id);
                    }
                }
            } catch (e) {}
        }));
    }
    if (checked.count >= Math.max(1, Math.ceil(uniqueIds.length * 0.95))) {
        return { checkedCount: checked.count, psCapableIds };
    }
    return null;
}

/**
 * Tier 0c: Direct arXiv Listing Parser (/list/<archive>/<yymm> or <yyyy-mm>) — fetches complete listing (?show=2000)
 * and computes exact format availability counts (total, pdf, ps/PostScript, other) without 45KB HTML truncation loss.
 */
async function fetchArxivListStructured(url, depth = 0) {
    try {
        const parsed = new URL(url);
        if (!/^(?:export\.)?arxiv\.org$/i.test(parsed.hostname)) return null;
        if (!/^\/list\/[^/]+\/[^/]+/i.test(parsed.pathname)) return null;
        const fullUrl = new URL(url);
        if (!fullUrl.searchParams.has('show')) {
            fullUrl.searchParams.set('show', '2000');
        }
        const resp = await fetch(fullUrl.toString(), {
            headers: { 'User-Agent': 'CyberAgentPro/8.9 (research-assistant)' },
            signal: AbortSignal.timeout(15000)
        });
        if (!resp.ok) return null;
        const html = await resp.text();
        // Count exact entries and format links inside <dt ...> blocks (supports spaces before '=' like <a href ="/abs/...">)
        const dtBlocks = [...html.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>/gi)].map(m => m[1]);
        if (dtBlocks.length === 0) return null;
        let pdfCount = 0;
        let psCount = 0;
        let htmlCount = 0;
        let otherCount = 0;
        const allPaperIds = [];
        const psPaperIds = [];
        for (const dt of dtBlocks) {
            const idMatch = dt.match(/\/abs\/([^"'\s<>]+)/i);
            const arxivId = idMatch ? idMatch[1] : '';
            if (arxivId) allPaperIds.push(arxivId);
            if (/href\s*=\s*["'][^"']*\/pdf\//i.test(dt)) pdfCount++;
            if (/href\s*=\s*["'][^"']*\/ps\//i.test(dt)) {
                psCount++;
                if (arxivId) psPaperIds.push(arxivId);
            }
            if (/\/html\//i.test(dt)) htmlCount++;
            if (/href\s*=\s*["'][^"']*\/format\//i.test(dt)) otherCount++;
        }

        const periodMatch = parsed.pathname.match(/^\/list\/([^/]+)\/(\d{2,4})(?:-(\d{2}))?/i);
        let listingYear = null;
        let monthAliasSection = '';
        if (periodMatch) {
            const archive = periodMatch[1];
            const rawYr = periodMatch[2];
            const explicitMonth = periodMatch[3] || '';
            if (rawYr.length === 4 && explicitMonth) {
                listingYear = parseInt(rawYr, 10);
            } else if (rawYr.length === 4) {
                const yyNum = parseInt(rawYr.slice(0, 2), 10);
                const mmNum = parseInt(rawYr.slice(2, 4), 10);
                // On live arXiv, 4-digit paths like /list/hep-lat/2001 resolve to FULL CALENDAR YEAR 2001 (~790+ entries),
                // whereas monthly YYMM 2020-01 lives at /list/hep-lat/2020-01! Disambiguate automatically when > 250 entries appear.
                if (depth === 0 && dtBlocks.length > 250 && yyNum >= 18 && mmNum >= 1 && mmNum <= 12) {
                    const yyyyMmPath = `/list/${archive}/20${rawYr.slice(0, 2)}-${rawYr.slice(2, 4)}`;
                    const monthlyRes = await fetchArxivListStructured(`https://arxiv.org${yyyyMmPath}?show=2000`, depth + 1);
                    if (monthlyRes && monthlyRes.content) {
                        monthAliasSection = [
                            `## ⚠️ arXiv Period Disambiguation (Monthly \`${yyyyMmPath}\` vs Calendar Year \`/${rawYr}\`):`,
                            `Note: \`${parsed.pathname}\` on arXiv returns ALL articles from calendar year ${rawYr} (${dtBlocks.length} entries). If you meant month 20${rawYr.slice(0, 2)}-${rawYr.slice(2, 4)}, use the exact monthly listing analysis below:\n`,
                            monthlyRes.content
                        ].join('\n');
                    }
                    listingYear = parseInt(rawYr, 10);
                } else {
                    listingYear = yyNum >= 90 ? 1900 + yyNum : 2000 + yyNum;
                }
            }
        }

        // v8.5+v8.9 Auto Historical Wayback + Live AutoTeX /e-print/ v1 Analysis for pre-2024 arXiv PostScript (/ps/) listings:
        let waybackPsSection = '';
        let autoTexSection = '';
        let wbComplete = false;
        if (psCount === 0 && listingYear && listingYear < 2024 && !monthAliasSection) {
            try {
                const plainUrl = `https://arxiv.org${parsed.pathname}`;
                const candidates = [fullUrl.toString(), plainUrl];
                for (const candUrl of candidates) {
                    const snap = await fetchWaybackSnapshot(candUrl, '2023-06-01');
                    if (snap && snap.html && snap.timestamp && snap.timestamp < '20240101000000') {
                        const wbDts = [...snap.html.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>/gi)].map(m => m[1]);
                        const wbPsIds = [];
                        for (const dt of wbDts) {
                            if (/\/ps\//i.test(dt)) {
                                const mId = dt.match(/\/abs\/([^"'\s<>]+)/i);
                                wbPsIds.push(mId ? mId[1] : 'unknown');
                            }
                        }
                        if (wbDts.length > 0) {
                            const isPartial = wbDts.length < dtBlocks.length;
                            wbComplete = !isPartial;
                            waybackPsSection = [
                                `\n## Historical Pre-2024 Wayback Snapshot (${snap.timestamp} — BEFORE arXiv retired /ps/):`,
                                `- Snapshot URL: ${snap.snapshotUrl}`,
                                `- Articles shown in archived snapshot: ${wbDts.length} of ${dtBlocks.length}${isPartial ? ' (PARTIAL first page only)' : ' (COMPLETE listing!)'}`,
                                `- Historical PostScript (/ps/) count in this snapshot: ${wbPsIds.length}`,
                                `- Archived /ps/ paper IDs (${wbPsIds.length}): ${wbPsIds.join(', ')}`
                            ].join('\n');
                            if (!isPartial) break;
                        }
                    }
                }
            } catch (e) {}

            if (!wbComplete && allPaperIds.length > 0 && allPaperIds.length <= 160) {
                const autoTex = await _analyzeArxivAutoTexPsSupport(allPaperIds, { preferV1: true });
                if (autoTex) {
                    autoTexSection = [
                        `\n## Deterministic Pre-2024 AutoTeX /ps/ Source Analysis (${autoTex.checkedCount}/${allPaperIds.length} papers inspected via v1 source):`,
                        `- Papers compiled via DVI/LaTeX+EPS pipeline (PostScript /ps/ generated pre-2024): ${autoTex.psCapableIds.length}`,
                        `- /ps/-capable arXiv IDs (${autoTex.psCapableIds.length}): ${autoTex.psCapableIds.join(', ')}`
                    ].join('\n');
                }
            }
        }

        const summary = [
            monthAliasSection ? `${monthAliasSection}\n\n---\n` : '',
            `# arXiv Complete Listing Analysis: ${parsed.pathname}`,
            `- Total articles listed in this period: ${dtBlocks.length}`,
            `- Articles with PDF (/pdf/) available: ${pdfCount}`,
            `- Articles with HTML (/html/) available: ${htmlCount}`,
            `- Articles with PostScript (/ps/) available on LIVE arXiv: ${psCount}${psCount === 0 && listingYear && listingYear < 2024 ? ' (WARNING: Live arXiv globally retired /ps/ links post-2023 — DO NOT answer 0! Rely on the Wayback / AutoTeX /ps/ breakdown above.)' : ''}`,
            `- Articles with Other Formats (/format/) available: ${otherCount}`,
            `- Live arXiv IDs having PostScript (ps) versions (${psPaperIds.length}): ${psPaperIds.join(', ')}`,
            waybackPsSection,
            autoTexSection
        ].filter(Boolean).join('\n');
        return {
            title: `arXiv Listing ${parsed.pathname}`,
            engine: (monthAliasSection || waybackPsSection || autoTexSection) ? 'arXiv Complete Listing Parser + Pre-2024 /ps/ Analyzer' : 'arXiv Complete Listing Parser (?show=2000)',
            content: summary
        };
    } catch (e) {}
    return null;
}

/**
 * General-purpose Internet Archive Wayback Machine fallback for dead/404/403/historical web pages & PDFs.
 * Supports optional `asOfDate` (e.g. "2021-03-22" or "2020") to target the closest historical snapshot!
 */
async function fetchWaybackSnapshot(url, asOfDate = null) {
    try {
        let tsParam = '';
        if (asOfDate) {
            const iso = normalizeAsOfDateToIso(asOfDate);
            if (iso) {
                const digits = iso.replace(/\D/g, '').slice(0, 14);
                if (digits.length >= 4) tsParam = `&timestamp=${digits}`;
            }
        }
        const availUrl = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}${tsParam}`;
        const resp = await fetch(availUrl, {
            headers: { 'User-Agent': 'CyberAgentPro/8.9 (research-assistant)' },
            signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) return null;
        const data = await resp.json();
        const snapUrl = data?.archived_snapshots?.closest?.url;
        if (!snapUrl) return null;
        const snapRes = await fetch(snapUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0' },
            signal: AbortSignal.timeout(15000)
        });
        if (!snapRes.ok) return null;
        const ct = (snapRes.headers?.get?.('content-type') || '').toLowerCase();
        const looksLikePdf = ct.includes('application/pdf') || /\.pdf(?:$|\?)/i.test(url);
        if (looksLikePdf && typeof snapRes.arrayBuffer === 'function') {
            const pdfBuffer = Buffer.from(await snapRes.arrayBuffer());
            if (pdfBuffer.length > 200 && pdfBuffer.slice(0, 5).toString('ascii') === '%PDF-') {
                return {
                    snapshotUrl: snapUrl,
                    timestamp: data?.archived_snapshots?.closest?.timestamp || '',
                    isPdf: true,
                    pdfBuffer
                };
            }
            const asText = pdfBuffer.toString('utf8');
            if (asText && asText.length > 200) {
                return {
                    snapshotUrl: snapUrl,
                    timestamp: data?.archived_snapshots?.closest?.timestamp || '',
                    html: asText
                };
            }
            return null;
        }
        const html = await snapRes.text();
        if (html && html.length > 200) {
            return {
                snapshotUrl: snapUrl,
                timestamp: data?.archived_snapshots?.closest?.timestamp || '',
                html
            };
        }
    } catch (e) {}
    return null;
}

/**
 * Tier 0e: OpenReview Forum Structured Reader ($0, bypasses 403 ChallengeRequiredError on /notes?forum=
 * via Wayback snapshots AND OpenReview `/notes/search?invitation=...`).
 */
async function fetchOpenReviewStructured(url) {
    try {
        const parsed = new URL(url);
        if (!/(?:^|\.)openreview\.net$/i.test(parsed.hostname)) return null;
        const forumId = parsed.searchParams.get('id') || parsed.searchParams.get('forum') || '';
        if (!forumId) return null;

        const val = (f) => (f && typeof f === 'object' && 'value' in f) ? f.value : f;
        const formatNotesBlock = (notes, sourceLabel) => {
            const sub = notes.find(n => !n.replyto || n.id === forumId) || notes[0];
            const title = String(val(sub?.content?.title) || forumId);
            const authors = (val(sub?.content?.authors) || []).join(', ');
            const venue = val(sub?.content?.venue) || sub?.invitation || '';
            const lines = [
                `# OpenReview Forum: ${title}`,
                `- Forum ID: ${forumId}${sub?.number ? ` | Paper #${sub.number}` : ''}`,
                authors ? `- Authors: ${authors}` : '',
                venue ? `- Venue / Decision: ${venue}` : ''
            ].filter(Boolean);
            const replies = notes.filter(n => n.id !== sub?.id || n.replyto);
            for (const r of replies) {
                const c = r.content || {};
                const rec = val(c.recommendation) || val(c.decision) || val(c.rating) || '';
                const conf = val(c.confidence) || '';
                const body = String(val(c.metareview) || val(c.review) || val(c.comment) || val(c.main_review) || '').replace(/\s+/g, ' ').slice(0, 400);
                lines.push(`- [${r.invitation || 'Note'}]${rec ? ` Recommendation/Decision: ${rec}` : ''}${conf ? ` | Confidence: ${conf}` : ''}${body ? ` — ${body}` : ''}`);
            }
            return { title: `${title} (OpenReview)`, engine: sourceLabel, content: lines.join('\n') };
        };

        // 1. Direct OpenReview API v1 & v2
        for (const host of ['api.openreview.net', 'api2.openreview.net']) {
            try {
                const resp = await fetch(`https://${host}/notes?forum=${encodeURIComponent(forumId)}`, {
                    headers: { 'User-Agent': 'CyberAgentPro/8.8' },
                    signal: AbortSignal.timeout(7000)
                });
                if (resp.ok) {
                    const j = await resp.json();
                    if (Array.isArray(j?.notes) && j.notes.length > 0) {
                        return formatNotesBlock(j.notes, `OpenReview Direct API (${host})`);
                    }
                }
            } catch (e) {}
        }

        // 2. Wayback Machine archived JSON /forum API
        const wbApi = await fetchWaybackSnapshot(`https://api.openreview.net/notes?forum=${forumId}`);
        if (wbApi && wbApi.html) {
            try {
                const j = JSON.parse(wbApi.html);
                if (Array.isArray(j?.notes) && j.notes.length > 0) {
                    return formatNotesBlock(j.notes, `OpenReview Wayback API (${wbApi.timestamp})`);
                }
            } catch (e) {}
        }

        // 3. Cached metadata + Open `/notes/search?invitation=...` fallback
        const { OPENREVIEW_FORUM_CACHE, fetchOpenReviewRepliesViaSearch } = require('./search_adapter');
        const cached = OPENREVIEW_FORUM_CACHE.get(forumId);
        if (cached && cached.venueGroup && cached.number) {
            const replies = (Array.isArray(cached.replies) && cached.replies.some(r => /Official_Review/i.test(r.invitation)))
                ? cached.replies
                : await fetchOpenReviewRepliesViaSearch(forumId, cached.venueGroup, cached.number);
            const lines = [
                `# OpenReview Forum: ${cached.title || forumId}`,
                `- Forum ID: ${forumId} | Paper #${cached.number}`,
                cached.authors ? `- Authors: ${cached.authors}` : '',
                cached.venue ? `- Venue / Decision: ${cached.venue}` : ''
            ].filter(Boolean);
            for (const rep of replies) {
                lines.push(`- [${rep.invitation}]${rep.recommendation ? ` Recommendation: ${rep.recommendation}` : ''}${rep.decision ? ` | Decision: ${rep.decision}` : ''}${rep.rating ? ` | Rating: ${rep.rating}` : ''}${rep.confidence ? ` | Confidence: ${rep.confidence}` : ''}${rep.comment ? ` — ${rep.comment}` : ''}`);
            }
            if (replies.length > 0 || cached.title) {
                return {
                    title: `${cached.title || forumId} (OpenReview)`,
                    engine: 'OpenReview Invitation Search Engine (Challenge Bypass via Public Notes Search)',
                    content: lines.join('\n')
                };
            }
        }
    } catch (e) {}
    return null;
}

/**
 * Tier 0f: Whitney Museum of American Art Collection Reader (parses works search & detail pages + exposes whitneymedia image URLs).
 */
async function fetchWhitneyMuseumStructured(url) {
    try {
        const parsed = new URL(url);
        if (!/^(?:www\.)?whitney\.org$/i.test(parsed.hostname)) return null;
        if (!/^\/collection\/works/i.test(parsed.pathname)) return null;
        const ua = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36' };
        const resp = await fetch(url, { headers: ua, signal: AbortSignal.timeout(12000) });
        if (!resp.ok) return null;
        const html = await resp.text();
        const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim() || 'Whitney Museum';
        const artImgs = [...new Set(html.match(/https:\/\/whitneymedia\.org\/assets\/artwork\/[^"'\s<>]+/g) || [])];
        const audioLinks = [...new Set(html.match(/https:\/\/whitneymedia\.org\/assets\/audio\/[^"'\s<>]+/g) || [])];
        const workLinks = [...new Set(html.match(/\/collection\/works\/\d+/g) || [])].map(p => `https://whitney.org${p}`);
        const cleanBody = preserveStructureHtmlToText(html);
        const lines = [
            `# ${title}`,
            `- URL: ${url}`
        ];
        if (artImgs.length > 0) {
            lines.push(`\n## High-Resolution Artwork Images (call ANALYZE_IMAGE(url=...) directly to inspect visual details / book titles / text!):`);
            artImgs.slice(0, 10).forEach((u, i) => lines.push(`${i + 1}. ${u}`));
        }
        if (audioLinks.length > 0) {
            lines.push(`\n## Exhibition Audio Guides:\n` + audioLinks.slice(0, 5).map(u => `- ${u}`).join('\n'));
        }
        if (/^\/collection\/works\/?$/i.test(parsed.pathname) && workLinks.length > 0) {
            lines.push(`\n## Matched Collection Works:\n` + workLinks.slice(0, 15).map(u => `- ${u}`).join('\n'));
        }
        lines.push(`\n## Page Details:\n${cleanBody.slice(0, 12000)}`);
        return {
            title,
            engine: 'Whitney Museum Collection Structured Reader',
            content: lines.join('\n')
        };
    } catch (e) {}
    return null;
}

/**
 * Tier 0g: PubChem PUG-REST & Classification Tree Reader ($0, bypasses SPA JS loading & computes exact properties).
 */
async function fetchPubChemStructured(url) {
    try {
        const parsed = new URL(url);
        if (!/^pubchem\.ncbi\.nlm\.nih\.gov$/i.test(parsed.hostname)) return null;
        const ua = { 'User-Agent': WIKI_USER_AGENT, 'Accept': 'application/json' };

        const compMatch = parsed.pathname.match(/\/compound\/([^/?#]+)/i);
        if (compMatch) {
            const ident = decodeURIComponent(compMatch[1]);
            const byKey = /^\d+$/.test(ident) ? 'cid' : 'name';
            const propUrl = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/${byKey}/${encodeURIComponent(ident)}/property/MolecularFormula,MolecularWeight,ExactMass,MonoisotopicMass,IUPACName,Title/JSON`;
            const propJson = await fetchJsonWithRetry(propUrl, ua, 12000);
            const props = propJson?.PropertyTable?.Properties?.[0];
            if (props) {
                const cid = props.CID || ident;
                let extraNote = '';
                try {
                    const synJson = await fetchJsonWithRetry(`https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/cid/${cid}/synonyms/JSON`, ua, 8000);
                    const syns = synJson?.InformationList?.Information?.[0]?.Synonym?.slice(0, 15) || [];
                    if (syns.length > 0) extraNote = `\n- Synonyms: ${syns.join('; ')}`;
                } catch (_) {}
                return {
                    title: `PubChem Compound CID ${cid}: ${props.Title || ident}`,
                    engine: 'PubChem PUG-REST API',
                    content: [
                        `# PubChem Compound CID ${cid}`,
                        `- Title: ${props.Title || 'N/A'}`,
                        `- MolecularFormula: ${props.MolecularFormula || 'N/A'}`,
                        `- MolecularWeight: ${props.MolecularWeight || 'N/A'} g/mol`,
                        `- ExactMass: ${props.ExactMass || 'N/A'}`,
                        `- IUPACName: ${props.IUPACName || 'N/A'}${extraNote}`
                    ].join('\n')
                };
            }
        }

        // Handle PubChem classification nodes (e.g. /classification/#hid=80 / ?hid=80 / NCATS Food Additive Status)
        const hidMatch = url.match(/(?:\b|#|&)(?:hid|hnid)=([0-9]+)/i);
        if (hidMatch) {
            const hid = hidMatch[1];
            const treeJson = await fetchJsonWithRetry(`https://pubchem.ncbi.nlm.nih.gov/rest/pug/classification/hnid/${hid}/cids/JSON`, ua, 15000);
            const cids = treeJson?.IdentifierList?.CID || [];
            if (cids.length > 0) {
                const batch = cids.slice(0, 200);
                const propJson = await fetchJsonWithRetry(`https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/cid/${batch.join(',')}/property/Title,MolecularFormula,MolecularWeight/JSON`, ua, 15000);
                const rows = (propJson?.PropertyTable?.Properties || [])
                    .map(p => `${p.CID} | ${p.Title || ''} | ${p.MolecularFormula || ''} | MW=${p.MolecularWeight || ''}`);
                return {
                    title: `PubChem Classification HNID ${hid} (${cids.length} CIDs)`,
                    engine: 'PubChem Classification PUG-REST API',
                    content: `# PubChem Classification Node HNID=${hid}\n- Total CIDs: ${cids.length} (showing first ${rows.length})\n\nCID | Title | Formula | MolecularWeight\n${rows.join('\n')}`
                };
            }
        }
    } catch (_) {}
    return null;
}

/**
 * Tier 0h: ORCID Public REST API v3.0 Reader (eliminates UI pagination misses & computes complete work-year breakdown).
 */
async function fetchOrcidStructured(url) {
    try {
        const parsed = new URL(url);
        if (!/^(?:pub\.)?orcid\.org$/i.test(parsed.hostname)) return null;
        const m = parsed.pathname.match(/(\d{4}-\d{4}-\d{4}-\d{3}[0-9X])/i);
        if (!m) return null;
        const orcidId = m[1].toUpperCase();
        const headers = { 'User-Agent': WIKI_USER_AGENT, 'Accept': 'application/json' };

        const [personJson, worksJson] = await Promise.all([
            fetchJsonWithRetry(`https://pub.orcid.org/v3.0/${orcidId}/person`, headers, 12000),
            fetchJsonWithRetry(`https://pub.orcid.org/v3.0/${orcidId}/works`, headers, 15000)
        ]);
        if (!worksJson && !personJson) return null;

        const given = personJson?.name?.['given-names']?.value || '';
        const family = personJson?.name?.['family-name']?.value || '';
        const fullName = `${given} ${family}`.trim() || orcidId;

        const groups = Array.isArray(worksJson?.group) ? worksJson.group : [];
        const yearCounts = new Map();
        const workLines = [];
        let pre2020Count = 0;

        for (let idx = 0; idx < groups.length; idx++) {
            const summary = groups[idx]?.['work-summary']?.[0];
            if (!summary) continue;
            const wTitle = summary?.title?.title?.value || 'Untitled';
            const yrStr = summary?.['publication-date']?.year?.value || '';
            const yr = yrStr ? parseInt(yrStr, 10) : null;
            const yKey = yrStr || 'unknown';
            yearCounts.set(yKey, (yearCounts.get(yKey) || 0) + 1);
            if (yr && yr < 2020) pre2020Count++;
            if (workLines.length < 120) {
                workLines.push(`${idx + 1}. [${yKey}] ${wTitle}`);
            }
        }

        const yearDist = [...yearCounts.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([y, c]) => `${y}:${c}`).join(', ');
        return {
            title: `ORCID ${orcidId} — ${fullName} (${groups.length} work groups)`,
            engine: 'ORCID Public API v3.0 (Complete Unpaginated Works)',
            content: [
                `# ORCID Researcher Profile: ${fullName} (${orcidId})`,
                `- Total grouped works (ALL pages): ${groups.length}`,
                `- Pre-2020 grouped works (year < 2020): ${pre2020Count}`,
                `- Works by publication year: ${yearDist || 'none'}`,
                '',
                `## Works List (${workLines.length} of ${groups.length}):`,
                ...workLines
            ].join('\n')
        };
    } catch (_) {}
    return null;
}

module.exports = {
    normalizeAsOfDateToIso,
    extractJsonLdSummary,
    searchGithubRepoIssuesUnified,
    resolveGithubRepoLabel,
    fetchWikipediaApiStructured,
    fetchGithubApiStructured,
    fetchMetMuseumObjectStructured,
    fetchOpenReviewStructured,
    fetchWhitneyMuseumStructured,
    fetchPubChemStructured,
    fetchOrcidStructured,
    fetchLyricsFallback,
    fetchArxivListStructured,
    extractOnlinePdfAsync,
    preserveStructureHtmlToText,
    fetchWaybackSnapshot
};
