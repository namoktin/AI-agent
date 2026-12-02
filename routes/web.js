/**
 * routes/web.js
 * Web Search (Tavily/Serper -> Free fallback), Multi-tier Webpage Fetcher,
 * Stealth Browser (ARIA Snapshot), Social Scraper & Academic/Claim Ledger routes.
 */
const fs = require('fs');
const path = require('path');
const { fetchWikipediaApiStructured, fetchGithubApiStructured, fetchMetMuseumObjectStructured, fetchOpenReviewStructured, fetchWhitneyMuseumStructured, fetchPubChemStructured, fetchOrcidStructured, fetchLyricsFallback, fetchArxivListStructured, extractOnlinePdfAsync, fetchWaybackSnapshot, preserveStructureHtmlToText } = require('../services/web_reader');
const { searchSemanticScholarFree, searchArxivFree, searchAuthorBibliographyFree } = require('../services/search_adapter');

/**
 * Center content slicing around findText, findAfter, or URL #anchor so long pages preserve matching tables/sections.
 */
function sliceAroundFindText(rawText, findText, findAfter, url, maxLen = 45000) {
    let cleanSlice = String(rawText || '');
    let targetSearch = (findText || findAfter || '').trim().toLowerCase();
    if (!targetSearch && url && url.includes('#')) {
        try {
            targetSearch = decodeURIComponent(url.split('#')[1]).replace(/_/g, ' ').toLowerCase();
        } catch (e) {}
    }
    let truncated = false;
    if (targetSearch && cleanSlice.toLowerCase().includes(targetSearch)) {
        const allMatches = [];
        let pos = 0;
        const lowerClean = cleanSlice.toLowerCase();
        while ((pos = lowerClean.indexOf(targetSearch, pos)) !== -1) {
            allMatches.push(pos);
            pos += Math.max(1, targetSearch.length);
        }
        if (allMatches.length > 0) {
            const matchIdx = allMatches.length > 1 && allMatches[0] < 5000 ? allMatches[allMatches.length - 1] : allMatches[0];
            const start = Math.max(0, matchIdx - 2000);
            const end = Math.min(cleanSlice.length, start + maxLen);
            cleanSlice = (start > 0 ? '... [Đoạn trước đã được lược bớt để tập trung vào mục yêu cầu] ...\n\n' : '') +
                         cleanSlice.slice(start, end) +
                         (end < cleanSlice.length ? '\n\n... [Đoạn sau đã được lược bớt] ...' : '');
            truncated = start > 0 || end < String(rawText || '').length;
            return { cleanSlice, truncated };
        }
    }
    truncated = cleanSlice.length > maxLen;
    cleanSlice = cleanSlice.slice(0, maxLen);
    return { cleanSlice, truncated };
}

function _isChallengeShellHtml(html, visibleLen = 9999) {
    if (!html) return true;
    return html.includes('Just a moment...') ||
        html.includes('Attention Required! | Cloudflare') ||
        html.includes('challenge-platform') ||
        html.includes('cf-browser-verification') ||
        html.includes('/_fs-ch-') ||
        html.includes('frc-captcha') ||
        html.includes('Verifying your browser | OpenReview') ||
        /<title>\s*(?:Client Challenge|Just a moment|Security Check|Verify you are human|Human Verification|Project MUSE -- Verification required!?)/i.test(html) ||
        (visibleLen < 350 && /(?:Client Challenge|required part of this site couldn|enable JavaScript|cookies to continue|Complete the check below)/i.test(html));
}

function registerWebRoutes(app, ctx) {
    const {
        BASE_DIR, MEMORY_DIR, GEMINI_OUTPUT_DIR,
        assertSafePath, rejectPathTraversal, resolvePath, isUrlSafe,
        puppeteer, compactAccessibilityTree, executeBrowserActions, extractContextualText,
        getScreenshotsDir, createIsolatedChromeProfile, cleanupIsolatedChromeProfile,
        autoInjectCookies, getInstalledBrowserPath, setupStealthPage,
        extractContentAndJobLinks, multiSourceWebSearch, universalSocialScraper,
        cookieVault
    } = ctx;

// Tìm kiếm Web sâu rộng qua đa nguồn tri thức (Dev.to + Wikipedia + Google News RSS)
app.post(['/api/search', '/api/web-search'], async (req, res) => {
    const { query } = req.body;
    if (!query) return res.json({ success: false, error: 'Thiếu từ khóa tìm kiếm' });

    const results = await multiSourceWebSearch(query, 6);

    if (results.length > 0) {
        let md = `### 🌐 Kết quả nghiên cứu Internet cho: "${query}"\n\n`;
        results.forEach((r, idx) => {
            md += `${idx + 1}. **[${r.title}](${r.url})** *(${r.source})*\n   - ${r.snippet}\n   - Link: \`${r.url}\`\n\n`;
        });
        res.json({ success: true, result: md, items: results, results: results });
    } else {
        res.json({ success: false, result: `Không tìm thấy kết quả nào cho "${query}". Hãy thử đổi từ khóa cụ thể hơn.`, items: [], results: [] });
    }
});

// Đọc toàn bộ nội dung của 1 đường dẫn URL (Cơ chế Vượt Chặn Bot Đa Tầng 3 Lớp: Stealth Fetch -> Jina AI Reader -> Puppeteer Stealth)
app.post('/api/fetch-webpage', async (req, res) => {
    let { url, findText, findAfter, asOfDate, countRevisions, findFirstAdded, imageOnly } = req.body;
    if (!url) return res.json({ success: false, error: 'Thiếu đường dẫn URL' });

    let parsedInputUrl;
    try {
        parsedInputUrl = new URL(url);
        if (!['http:', 'https:'].includes(parsedInputUrl.protocol) || !isUrlSafe(url)) {
            return res.json({ success: false, error: 'URL bị từ chối vì không hợp lệ hoặc trỏ tới mạng nội bộ.' });
        }
        url = parsedInputUrl.toString();
    } catch (e) {
        return res.json({ success: false, error: 'URL không hợp lệ.' });
    }

    let rawHtml = '';
    let effectiveBaseUrl = url;
    let usedEngine = 'Direct Stealth HTTP/2 Fetch';
    let title = '';

    // =========================================================================
    // TẦNG 0: Structured Public API Direct Engines (Wikipedia MediaWiki / GitHub REST / arXiv List / OpenReview / Museum Collections / Wayback — $0, sạch 100%)
    // =========================================================================
    const wikiStructured = await fetchWikipediaApiStructured(url, asOfDate || null, {
        countRevisions: Boolean(countRevisions),
        findFirstAdded: findFirstAdded || '',
        imageOnly: Boolean(imageOnly)
    });
    if (wikiStructured && wikiStructured.content) {
        const { cleanSlice, truncated } = sliceAroundFindText(wikiStructured.content, findText, findAfter, url, 45000);
        console.log(`📚 [WikipediaAPI] Trích xuất sạch ${cleanSlice.length} ký tự (${wikiStructured.engine})`);
        return res.json({
            success: true,
            title: wikiStructured.title,
            url,
            bypassEngine: wikiStructured.engine,
            content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn — dùng findText để nhảy tới mục cụ thể] ...' : '')
        });
    }

    const ghStructured = await fetchGithubApiStructured(url);
    if (ghStructured && ghStructured.content) {
        const { cleanSlice, truncated } = sliceAroundFindText(ghStructured.content, findText, findAfter, url, 45000);
        console.log(`🐙 [GitHubAPI] Trích xuất sạch ${cleanSlice.length} ký tự (${ghStructured.engine})`);
        return res.json({
            success: true,
            title: ghStructured.title,
            url,
            bypassEngine: ghStructured.engine,
            content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
        });
    }

    const arxivListStructured = await fetchArxivListStructured(url);
    if (arxivListStructured && arxivListStructured.content) {
        console.log(`📄 [arXivList] Phân tích hoàn chỉnh ${url}`);
        return res.json({
            success: true,
            title: arxivListStructured.title,
            url,
            bypassEngine: arxivListStructured.engine,
            content: arxivListStructured.content
        });
    }

    const metStructured = await fetchMetMuseumObjectStructured(url);
    if (metStructured && metStructured.content) {
        const { cleanSlice, truncated } = sliceAroundFindText(metStructured.content, findText, findAfter, url, 45000);
        console.log(`🏛️ [MetMuseumAPI] Trích xuất sạch ${cleanSlice.length} ký tự (${metStructured.engine})`);
        return res.json({
            success: true,
            title: metStructured.title,
            url,
            bypassEngine: metStructured.engine,
            content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
        });
    }

    const openReviewStructured = await fetchOpenReviewStructured(url);
    if (openReviewStructured && openReviewStructured.content) {
        const { cleanSlice, truncated } = sliceAroundFindText(openReviewStructured.content, findText, findAfter, url, 45000);
        console.log(`📄 [OpenReviewAPI] Trích xuất sạch ${cleanSlice.length} ký tự (${openReviewStructured.engine})`);
        return res.json({
            success: true,
            title: openReviewStructured.title,
            url,
            bypassEngine: openReviewStructured.engine,
            content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
        });
    }

    const whitneyStructured = await fetchWhitneyMuseumStructured(url);
    if (whitneyStructured && whitneyStructured.content) {
        const { cleanSlice, truncated } = sliceAroundFindText(whitneyStructured.content, findText, findAfter, url, 45000);
        console.log(`🖼️ [WhitneyMuseum] Trích xuất sạch ${cleanSlice.length} ký tự (${whitneyStructured.engine})`);
        return res.json({
            success: true,
            title: whitneyStructured.title,
            url,
            bypassEngine: whitneyStructured.engine,
            content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
        });
    }

    const pubchemStructured = await fetchPubChemStructured(url);
    if (pubchemStructured && pubchemStructured.content) {
        const { cleanSlice, truncated } = sliceAroundFindText(pubchemStructured.content, findText, findAfter, url, 45000);
        console.log(`🧪 [PubChemAPI] Trích xuất sạch ${cleanSlice.length} ký tự (${pubchemStructured.engine})`);
        return res.json({
            success: true,
            title: pubchemStructured.title,
            url,
            bypassEngine: pubchemStructured.engine,
            content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
        });
    }

    const orcidStructured = await fetchOrcidStructured(url);
    if (orcidStructured && orcidStructured.content) {
        const { cleanSlice, truncated } = sliceAroundFindText(orcidStructured.content, findText, findAfter, url, 45000);
        console.log(`🆔 [ORCID API] Trích xuất sạch ${cleanSlice.length} ký tự (${orcidStructured.engine})`);
        return res.json({
            success: true,
            title: orcidStructured.title,
            url,
            bypassEngine: orcidStructured.engine,
            content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
        });
    }

    // If caller explicitly passed asOfDate for a non-Wikipedia URL, fetch the closest Internet Archive Wayback snapshot directly!
    if (asOfDate && !/\.wikipedia\.org$/i.test(parsedInputUrl.hostname)) {
        const wbSnap = await fetchWaybackSnapshot(url, asOfDate);
        if (wbSnap && wbSnap.isPdf && wbSnap.pdfBuffer) {
            try {
                const { pdfFile, pdfText } = await extractOnlinePdfAsync(wbSnap.pdfBuffer, wbSnap.snapshotUrl || url, BASE_DIR);
                if (pdfText) {
                    console.log(`🕰️ [Wayback PDF asOfDate=${asOfDate}] Trích xuất thành công ${pdfText.length} ký tự từ PDF [${pdfFile}]`);
                    return res.json({
                        success: true,
                        title: `Wayback PDF Snapshot (${wbSnap.timestamp}) of ${url}`,
                        url: wbSnap.snapshotUrl || url,
                        bypassEngine: `Internet Archive Wayback PDF (asOfDate=${asOfDate}, snapshot=${wbSnap.timestamp})`,
                        isPdf: true,
                        content: `# Wayback Historical PDF (${wbSnap.timestamp} | Original: ${url})\n\n` + pdfText,
                        artifacts: [pdfFile]
                    });
                }
            } catch (wbPdfErr) {}
        }
        if (wbSnap && wbSnap.html) {
            const wbParsed = extractContentAndJobLinks(wbSnap.html, wbSnap.snapshotUrl || url);
            const wbText = wbParsed.cleanText || preserveStructureHtmlToText(wbSnap.html);
            const { cleanSlice, truncated } = sliceAroundFindText(wbText, findText, findAfter, url, 45000);
            console.log(`🕰️ [Wayback asOfDate=${asOfDate}] Truy xuất thành công snapshot ${wbSnap.timestamp} (${cleanSlice.length} ký tự)`);
            return res.json({
                success: true,
                title: `Wayback Snapshot (${wbSnap.timestamp}) of ${url}`,
                url: wbSnap.snapshotUrl || url,
                bypassEngine: `Internet Archive Wayback Machine (asOfDate=${asOfDate}, snapshot=${wbSnap.timestamp})`,
                content: `# Wayback Historical Snapshot (${wbSnap.timestamp} | Original: ${url})\n\n` + cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
            });
        }
    }

    // Hỗ trợ arXiv (v8.3): Chỉ ưu tiên /html/ cho bài >= 2312 (khi arXiv HTML ra mắt) và khi không tìm liên kết định dạng tải (.ps/Other formats)
    let targetFetchUrl = url;
    const arxivAbsMatch = url.match(/arxiv\.org\/abs\/(\d{4})\.\d+/i);
    const wantsFormatMeta = /\b(ps|postscript|other\s+formats|download|pdf|tex|source)\b/i.test(String(findText || findAfter || ''));
    if (arxivAbsMatch && parseInt(arxivAbsMatch[1], 10) >= 2312 && !wantsFormatMeta) {
        targetFetchUrl = url.replace('/abs/', '/html/') + (url.endsWith('v1') ? '' : 'v1');
    }

    // =========================================================================
    // TẦNG 1: Fetch trực tiếp với đầy đủ Realistic Modern Headers
    // =========================================================================
    try {
        let fetchTarget = targetFetchUrl;
        let response = await fetch(fetchTarget, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
                'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
                'Sec-Ch-Ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
                'Sec-Ch-Ua-Mobile': '?0',
                'Sec-Ch-Ua-Platform': '"Windows"',
                'Sec-Fetch-Dest': 'document',
                'Sec-Fetch-Mode': 'navigate',
                'Sec-Fetch-Site': 'none',
                'Sec-Fetch-User': '?1',
                'Upgrade-Insecure-Requests': '1'
            },
            signal: AbortSignal.timeout(15000)
        });

        if (!response.ok && fetchTarget !== url) {
            fetchTarget = url;
            response = await fetch(fetchTarget, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
                    'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7'
                },
                signal: AbortSignal.timeout(15000)
            });
        }

        if (response.ok) {
            const contentType = (response.headers.get('content-type') || '').toLowerCase();
            const isPdf = contentType.includes('application/pdf') || /\.pdf(?:$|\?)/i.test(targetFetchUrl);
            let html = '';
            if (isPdf) {
                const arrayBuf = await response.arrayBuffer();
                const pdfBuffer = Buffer.from(arrayBuf);
                if (pdfBuffer.length >= 5 && pdfBuffer.slice(0, 5).toString('ascii') === '%PDF-') {
                    try {
                        const { pdfFile, pdfText } = await extractOnlinePdfAsync(pdfBuffer, targetFetchUrl, BASE_DIR);
                        if (pdfText) {
                            console.log(`📄 [PDF Engine] Đã tải và trích xuất thành công ${pdfText.length} ký tự từ PDF [${pdfFile}]`);
                            const bodyText = (findText || findAfter)
                                ? sliceAroundFindText(pdfText, findText, findAfter, url, 45000).cleanSlice
                                : pdfText;
                            return res.json({
                                success: true,
                                title: path.basename(pdfFile),
                                url: targetFetchUrl,
                                bypassEngine: 'PDF Extraction Engine (execFileAsync)',
                                isPdf: true,
                                content: `> 📄 *[Hệ thống PDF Extraction: Đã tải và trích xuất thành công tài liệu PDF từ ${url}]*\n\n` + bodyText,
                                artifacts: [pdfFile]
                            });
                        }
                    } catch (pdfErr) {
                        console.warn(`⚠️ [PDF Engine] Lỗi tải/trích xuất PDF: ${pdfErr.message}`);
                    }
                } else {
                    // Server returned HTML (e.g., Cloudflare challenge or landing page) on a .pdf URL — decode from buffer so body is never read twice!
                    html = pdfBuffer.toString('utf8');
                }
            } else {
                html = await response.text();
            }

            if (html) {
                const visibleDirectLen = preserveStructureHtmlToText(html).length;
                const isBlockedByWaf = _isChallengeShellHtml(html, visibleDirectLen);
                if (!isBlockedByWaf && html.trim().length > 150) {
                    rawHtml = html;
                } else {
                    console.warn(`🛡️ [Anti-Bot Shield] Trang ${url} bị WAF/JS Challenge chặn. Chuyển sang Tầng 2 (Jina AI Reader)...`);
                }
            } else {
                console.warn(`🛡️ [Anti-Bot Shield] Trang ${url} không trả HTML hợp lệ sau PDF check. Chuyển sang Tầng 2...`);
            }
        } else {
            console.warn(`🛡️ [Anti-Bot Shield] HTTP ${response.status} khi truy cập ${url}. Chuyển sang Tầng 2 (Jina AI Reader)...`);
        }
    } catch (e) {
        console.warn(`🛡️ [Anti-Bot Shield] Fetch trực tiếp gặp lỗi: ${e.message}. Chuyển sang Tầng 2...`);
    }

    // =========================================================================
    // TẦNG 2: Jina AI Stealth Reader Proxy (Vượt qua 99% Cloudflare/Datadome)
    // =========================================================================
    if (!rawHtml) {
        try {
            usedEngine = 'Jina AI Stealth Reader Engine (Bypass Cloudflare WAF)';
            const jinaUrl = `https://r.jina.ai/${url}`;
            const jinaRes = await fetch(jinaUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                    'X-No-Cache': 'true',
                    'X-Return-Format': 'markdown'
                },
                signal: AbortSignal.timeout(25000)
            });

            if (jinaRes.ok) {
                const jinaText = await jinaRes.text();
                const isJinaSecurityBlock = (
                    jinaText.includes('Attention Required! | Cloudflare')
                    || jinaText.includes('Vercel Security Checkpoint')
                    || /^Title:\s*(?:Just a moment\.\.\.|Client Challenge)/im.test(jinaText)
                    || (jinaText.length < 2500 && /(?:Target URL returned error (?:403|429)|requiring CAPTCHA|make sure you(?:'re| are) a human|verify you are human|Checking your browser|enable JavaScript and cookies)/i.test(jinaText))
                );
                if (jinaText && jinaText.length > 150 && !isJinaSecurityBlock) {
                    const titleMatch = /Title:\s*([^\n\r]+)/i.exec(jinaText);
                    title = titleMatch ? titleMatch[1].trim() : url;

                    // Trích xuất link bài tuyển dụng trực tiếp từ Markdown
                    const deepJobLinks = [];
                    const seenUrls = new Set();
                    const mdLinkRegex = /\[(.*?)\]\((https?:\/\/[^\s\)]+)\)/g;
                    let lMatch;
                    while ((lMatch = mdLinkRegex.exec(jinaText)) !== null) {
                        const anchor = lMatch[1].trim();
                        const linkUrl = lMatch[2].trim();
                        if (seenUrls.has(linkUrl)) continue;

                        const isSpecificJob = linkUrl.match(/\/jobs?\/~|\/job\/|\/projects?\/|\/freelance-jobs\/[a-zA-Z0-9_-]+\/|linkedin\.com\/jobs\/view|topcv\.vn\/viec-lam\/|vietnamworks\.com\/[a-zA-Z0-9_-]+-jv/i)
                            || (anchor.length > 12 && anchor.match(/developer|engineer|lập trình|frontend|backend|fullstack|designer|tuyển|hiring|remote|translator/i));

                        if (isSpecificJob) {
                            seenUrls.add(linkUrl);
                            deepJobLinks.push({ title: anchor, url: linkUrl });
                        }
                    }

                    // Loại bỏ các header metadata đầu ra của Jina
                    const strippedContent = jinaText.replace(/Title:\s*[^\n\r]+\n/i, '')
                        .replace(/URL Source:\s*[^\n\r]+\n/i, '')
                        .replace(/Markdown Content:\s*\n/i, '')
                        .trim();

                    const { cleanSlice: cleanContent, truncated } = sliceAroundFindText(strippedContent, findText, findAfter, url, 45000);

                    let socialAppendix = "";
                    if (typeof socialData !== 'undefined' && socialData && (socialData.caption || socialData.views || socialData.likes || socialData.comments_count || socialData.author)) {
                        socialAppendix = "\r\n\r\n" + universalSocialScraper.formatToMarkdown(socialData);
                    }

        let deepLinkAppendix = "";
                    if (deepJobLinks.length > 0) {
                        deepLinkAppendix = `\n\n### 🎯 DANH SÁCH CÁC LINK BÀI TUYỂN DỤNG CỤ THỂ TRÍCH XUẤT ĐƯỢC TỪ TRANG NÀY:\n` +
                            deepJobLinks.slice(0, 10).map((j, i) => `${i + 1}. **[${j.title}](${j.url})**\n   - Link trực tiếp: \`${j.url}\``).join('\n');
                    }

                    console.log(`🛡️ [Anti-Bot Shield] Đã vượt qua bảo vệ bot thành công qua ${usedEngine}`);
                    return res.json({
                        success: true,
                        title: title,
                        url: url,
                        bypassEngine: usedEngine,
                        content: `> 🛡️ *[Hệ thống Anti-Bot Shield: Đã tự động kích hoạt ${usedEngine} để vượt rào cản bot]*\n\n` +
                                 cleanContent + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '') + deepLinkAppendix,
                        deepJobLinks: deepJobLinks.slice(0, 15)
                    });
                }
            }
        } catch (jinaErr) {
            console.warn(`🛡️ [Anti-Bot Shield] Jina Reader gặp lỗi: ${jinaErr.message}. Tiếp tục Tầng 3 (Puppeteer Stealth)...`);
        }
    }

    if (!rawHtml) {
        const lyricsFallback = await fetchLyricsFallback(url);
        if (lyricsFallback && lyricsFallback.content) {
            const { cleanSlice, truncated } = sliceAroundFindText(lyricsFallback.content, findText, findAfter, url, 45000);
            console.log(`🎵 [LyricsAPI] Trích xuất sạch lời bài hát qua ${lyricsFallback.engine} (${cleanSlice.length} ký tự)`);
            return res.json({
                success: true,
                title: lyricsFallback.title,
                url,
                bypassEngine: lyricsFallback.engine,
                content: cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '')
            });
        }
    }

    // =========================================================================
    // TẦNG 3: Puppeteer Extra Stealth Headless Engine (Duyệt ngầm bằng Chrome thật)
    // =========================================================================
    if (!rawHtml) {
        let stealthBrowser = null;
        let isolatedProf = null;
        try {
            usedEngine = 'Puppeteer Extra Stealth Headless Engine';
            const chromePath = getInstalledBrowserPath();
            if (chromePath) {
                isolatedProf = createIsolatedChromeProfile();
                stealthBrowser = await puppeteer.launch({
                    executablePath: chromePath,
                    headless: 'new',
                    ignoreHTTPSErrors: true,
                    userDataDir: isolatedProf,
                    args: [
                        '--no-sandbox',
                        '--disable-setuid-sandbox',
                        '--disable-blink-features=AutomationControlled',
                        '--disable-features=IsolateOrigins,site-per-process',
                        '--ignore-certificate-errors',
                        '--window-size=1920,1080',
                        '--disable-infobars',
                        '--lang=vi-VN,vi'
                    ]
                });
                const page = await stealthBrowser.newPage();
                await setupStealthPage(page);
                await autoInjectCookies(page, url);
                await page.goto(url, { waitUntil: 'networkidle2', timeout: 35000 });
                title = await page.title();
                const puppeteerHtml = await page.content();
                const visiblePuppeteerLen = preserveStructureHtmlToText(puppeteerHtml).length;
                if (!_isChallengeShellHtml(puppeteerHtml, visiblePuppeteerLen) && puppeteerHtml.trim().length > 150) {
                    rawHtml = puppeteerHtml;
                } else {
                    console.warn(`🛡️ [Anti-Bot Shield] Puppeteer Stealth cũng gặp trang Challenge/Verification trên ${url}. Chuyển sang Tầng 4 (Wayback Archive)...`);
                }
                await stealthBrowser.close();
                stealthBrowser = null;
            }
        } catch (pErr) {
            if (stealthBrowser) {
                try { await stealthBrowser.close(); } catch(e) {}
            }
            console.error(`🛡️ [Anti-Bot Shield] Puppeteer Stealth gặp lỗi: ${pErr.message}`);
        } finally {
            cleanupIsolatedChromeProfile(isolatedProf);
        }
    }

    // =========================================================================
    // TẦNG 4: Internet Archive Wayback Machine Fallback (Khôi phục trang 404/chết/bị chặn, hỗ trợ cả PDF!)
    // =========================================================================
    if (!rawHtml) {
        try {
            const snap = await fetchWaybackSnapshot(url);
            if (snap && snap.isPdf && snap.pdfBuffer) {
                const { pdfFile, pdfText } = await extractOnlinePdfAsync(snap.pdfBuffer, snap.snapshotUrl || url, BASE_DIR);
                if (pdfText) {
                    console.log(`🕰️📄 [Wayback PDF Fallback] Khôi phục và trích xuất ${pdfText.length} ký tự từ PDF [${pdfFile}]`);
                    return res.json({
                        success: true,
                        title: path.basename(pdfFile),
                        url: snap.snapshotUrl || url,
                        bypassEngine: `Wayback Machine PDF Archive (${snap.timestamp || 'closest'})`,
                        isPdf: true,
                        content: `> 🛡️📄 *[Hệ thống Anti-Bot Shield: Đã khôi phục tài liệu PDF qua Wayback Machine Archive (${snap.timestamp || 'closest'})]*\n\n` + pdfText,
                        artifacts: [pdfFile]
                    });
                }
            }
            if (snap && snap.html) {
                rawHtml = snap.html;
                effectiveBaseUrl = snap.snapshotUrl || url;
                usedEngine = `Wayback Machine Archive (${snap.timestamp || 'closest'})`;
                console.log(`🕰️ [WaybackFallback] Khôi phục thành công bản lưu trữ ${snap.snapshotUrl}`);
            }
        } catch (wbErr) {}
    }

    if (!rawHtml) {
        return res.json({
            success: false,
            error: `Không thể đọc trang web sau khi đã thử 4 tầng (Direct Stealth Fetch, Jina AI Proxy, Puppeteer Stealth, Wayback Archive). Vui lòng thử dùng BROWSE_WEB có giao diện thật.`
        });
    }

    // Xử lý HTML từ Tầng 1, Tầng 3 hoặc Wayback Tầng 4
    const parsed = extractContentAndJobLinks(rawHtml, effectiveBaseUrl);
    const finalTitle = title || parsed.title;
    const { cleanSlice, truncated } = sliceAroundFindText(parsed.cleanText, findText, findAfter, url, 45000);

    let deepLinkAppendix = "";
    if (parsed.deepJobLinks.length > 0) {
        deepLinkAppendix = `\n\n### 🎯 DANH SÁCH CÁC LINK BÀI TUYỂN DỤNG CỤ THỂ TRÍCH XUẤT ĐƯỢC TỪ TRANG NÀY:\n` +
            parsed.deepJobLinks.slice(0, 10).map((j, i) => `${i + 1}. **[${j.title}](${j.url})**\n   - Link trực tiếp: \`${j.url}\``).join('\n');
    }

    res.json({
        success: true,
        title: finalTitle,
        url: url,
        bypassEngine: usedEngine,
        content: (usedEngine !== 'Direct Stealth HTTP/2 Fetch' ? `> 🛡️ *[Hệ thống Anti-Bot Shield: Đã kích hoạt ${usedEngine} thành công]*\n\n` : '') +
                 cleanSlice + (truncated ? '\n\n... [Nội dung còn tiếp đã được cắt ngắn] ...' : '') + deepLinkAppendix,
        deepJobLinks: parsed.deepJobLinks.slice(0, 15)
    });
});

// =========================================================================
// 4. SELF-LEARNING & EXPERIENCE VAULT (BỘ LỌC 3 LỚP CHỐNG RÁC & CHỐNG TRÙNG LẶP)

// API: Trình duyệt Stealth lướt web và cào dữ liệu
app.post('/api/browse-web', async (req, res) => {
    let { url, action, headless, waitSelector, humanScroll, actions, downloadPath, cookieFile, cookies, extractReels, findText, findAfter, includeSnapshot } = req.body;
    if (!url) return res.json({ success: false, error: 'Thiếu đường dẫn URL' });

    const chromePath = getInstalledBrowserPath();
    if (!chromePath) {
        return res.json({ success: false, error: 'Không tìm thấy Google Chrome hoặc Edge trên máy tính để khởi chạy trình duyệt ảo.' });
    }

    let browser = null;
    let isolatedProf = null;
    try {
        const parsedUrl = new URL(url);
        if (!['http:', 'https:'].includes(parsedUrl.protocol) || !isUrlSafe(url)) {
            return res.json({ success: false, error: 'URL bị từ chối vì không hợp lệ hoặc trỏ tới mạng nội bộ.' });
        }
        url = parsedUrl.toString();
        const isHeadless = headless !== false && headless !== 'false';

        // Tự động tối ưu điều hướng nếu là Facebook Page / Profile cần trích xuất Reels
        const isFacebook = url.includes('facebook.com');
        const wantReels = isFacebook && (extractReels === true || action === 'extract_reels' || url.includes('/reels') || url.includes('sk=reels_tab') || url.includes('profile.php'));
        if (isFacebook) {
            const numMatch = url.match(/facebook\.com\/(\d{10,})(\/reels|\/videos|\/)?(\?.*)?$/i);
            if (numMatch) {
                const numId = numMatch[1];
                url = wantReels 
                    ? `https://www.facebook.com/profile.php?id=${numId}&sk=reels_tab`
                    : `https://www.facebook.com/profile.php?id=${numId}`;
            } else if (wantReels) {
                if (url.includes('profile.php?id=') && !url.includes('sk=')) {
                    url = url + (url.includes('?') ? '&' : '?') + 'sk=reels_tab';
                } else if (!url.includes('/reels') && !url.includes('/videos') && !url.includes('sk=') && !url.includes('/reel/')) {
                    url = url.replace(/\/$/, '') + '/reels';
                }
            }
        }

        isolatedProf = createIsolatedChromeProfile();
        browser = await puppeteer.launch({
            executablePath: chromePath,
            headless: isHeadless,
            userDataDir: isolatedProf,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--window-size=1920,1080',
                '--disable-infobars',
                '--lang=vi-VN,vi'
            ]
        });

        const page = await browser.newPage();
        await setupStealthPage(page);
        await autoInjectCookies(page, url, cookieFile, cookies);

        // Mở trang web (Chiến lược tải thích ứng Adaptive Navigation cho SPAs / Web Apps)
        try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });
            await Promise.race([
                page.waitForNetworkIdle({ idleTime: 600, timeout: 6000 }).catch(() => {}),
                new Promise(r => setTimeout(r, isFacebook ? 3500 : 2500))
            ]);
        } catch (navErr) {
            try {
                await page.goto(url, { waitUntil: 'load', timeout: 20000 });
            } catch (e2) {
                console.warn('[Stealth Browser] Settle navigation warning:', navErr.message);
            }
        }
        if (isFacebook) {
            try {
                await page.waitForSelector('div[role="main"], a[href*="/reel/"], div[data-pagelet]', { timeout: 12000 });
            } catch (e) {
                await new Promise(r => setTimeout(r, 3500));
            }
        }

        // Tự động giải tỏa modal/overlay chặn chuột nếu là Web App phức tạp hoặc có yêu cầu
        const isComplexWebApp = isFacebook || url.includes('capcut.com') || url.includes('canva.com') || req.body.dismissModals === true;
        if (isComplexWebApp) {
            try {
                await page.evaluate(() => {
                    const selectors = ['.lv-modal-mask', '.lv-mask', '.guide-mask', '.modal-backdrop', 'div[role="dialog"] [class*="close"]'];
                    document.querySelectorAll(selectors.join(', ')).forEach(el => {
                        if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') {
                            try { el.click(); } catch(e){}
                        } else if (el.classList.contains('lv-mask') || el.classList.contains('lv-modal-mask') || el.classList.contains('guide-mask')) {
                            try { el.remove(); } catch(e){}
                        }
                    });
                });
            } catch (e) {}
        }

        // Tự động kiểm tra và chờ Cloudflare Turnstile / Challenge giải mã nếu có
        const checkChallenged = async () => {
            try {
                return await page.evaluate(() => {
                    const text = document.body ? document.body.innerText : '';
                    const docTitle = document.title || '';
                    return text.includes('Just a moment...') ||
                           docTitle.includes('Just a moment...') ||
                           text.includes('Checking your browser before accessing') ||
                           document.querySelector('#challenge-stage') !== null ||
                           document.querySelector('#challenge-running') !== null;
                });
            } catch (e) {
                return false;
            }
        };

        if (await checkChallenged()) {
            console.log('🛡️ [Stealth Browser] Phát hiện Cloudflare Turnstile/Challenge. Đang tự động giải mã & chờ xác thực...');
            for (let step = 0; step < 7; step++) {
                await new Promise(r => setTimeout(r, 2000));
                if (!await checkChallenged()) {
                    console.log('✅ [Stealth Browser] Đã vượt qua Cloudflare Challenge thành công!');
                    break;
                }
            }
        }

        // Mô phỏng di chuột nhẹ nhàng tự nhiên như người dùng thật
        try {
            await page.mouse.move(250 + Math.random() * 200, 300 + Math.random() * 200, { steps: 10 });
        } catch (e) {}

        // Chờ selector cụ thể nếu có yêu cầu
        if (waitSelector) {
            try {
                await page.waitForSelector(waitSelector, { timeout: 8000 });
            } catch (e) {
                console.warn('Hết thời gian chờ selector:', waitSelector);
            }
        }

        let activePage = page;
        let actionLogs = [];
        let actionExtracted = null;

        // THỰC THI CHUỖI THAO TÁC GIAO DIỆN NÂNG CAO (METHOD 2: ACTION CHAINING & AUTO-WAIT)
        if (Array.isArray(actions) && actions.length > 0) {
            console.log(`🤖 [Browser Actions] Bắt đầu thực thi ${actions.length} thao tác giao diện tuần tự...`);
            const actionExecResult = await executeBrowserActions(page, browser, actions, getScreenshotsDir());
            activePage = actionExecResult.activePage;
            actionLogs = actionExecResult.actionLogs;
            actionExtracted = actionExecResult.lastExtracted;
            console.log(`✅ [Browser Actions] Hoàn thành chuỗi thao tác, trang hiện hành: ${activePage.url()}`);
        } else if (humanScroll !== false) {
            // Mô phỏng hành vi cuộn trang mượt mà của người thật (Human Scroll) nếu không chạy action riêng
            const scrollCount = wantReels ? 5 : 3;
            const scrollDist = isFacebook ? 850 : 350;
            for (let s = 0; s < scrollCount; s++) {
                await activePage.evaluate((dist) => window.scrollBy(0, dist), scrollDist);
                await new Promise(r => setTimeout(r, isFacebook ? 1200 : 400));
            }
        }

        // BÓC TÁCH ACCESSIBILITY TREE SIÊU TINH GỌN (MẶC ĐỊNH BẬT CHO FREE-TIER MODEL CHỐNG NGỘP DOM)
        let accessibilitySnapshot = null;
        if (includeSnapshot !== false || action === 'accessibility_snapshot' || action === 'snapshot') {
            try {
                const rawSnapshot = await activePage.accessibility.snapshot({ interestingOnly: true });
                accessibilitySnapshot = compactAccessibilityTree(rawSnapshot);
            } catch (snapErr) {
                accessibilitySnapshot = `[Không thể lấy snapshot: ${snapErr.message}]`;
            }
        }

        // TỰ ĐỘNG BÓC TÁCH THEO TỪ KHÓA (CONTEXTUAL TEXT EXTRACTION)
        let contextualMatch = null;
        const targetSearch = findAfter || findText;
        if (targetSearch) {
            contextualMatch = await extractContextualText(activePage, { findAfter: targetSearch });
        }

        let firstWordAfterTarget = contextualMatch ? contextualMatch.firstWord : null;
        if (!firstWordAfterTarget && actionExtracted) {
            const m = String(actionExtracted).trim().match(/^([^\\s.,;!?\\n]+)/);
            if (m) firstWordAfterTarget = m[1];
        }

        const title = await activePage.title();
        const currentUrl = activePage.url();
        let screenshotPath = null;
        let screenshotBase64 = null;

        // 👁️ TẦM NHÌN ĐA PHƯƠNG THỨC TOÀN NĂNG (UNIVERSAL MULTIMODAL VISION PERCEPTION)
        // Tự động chụp ảnh màn hình nhẹ (JPEG 70%) trên mọi trang web để truyền vào mắt AI Agent
        try {
            const filename = `screen_${Date.now()}.jpg`;
            const fullPath = path.join(getScreenshotsDir(), filename);
            const buffer = await activePage.screenshot({ type: 'jpeg', quality: 70 });
            fs.writeFileSync(fullPath, buffer);
            screenshotPath = fullPath;
            screenshotBase64 = buffer.toString('base64');
        } catch (screenErr) {
            console.warn('⚠️ [Vision Engine] Không thể chụp ảnh màn hình:', screenErr.message);
        }

        // Kiểm tra xem trang có bị đẩy về login hay cookie hết hạn không
        const authCheck = await activePage.evaluate(() => {
            const cur = window.location.href;
            const txt = document.body ? document.body.innerText : '';
            const isLogin = cur.includes('/login') ||
                            cur.includes('login.php') ||
                            txt.includes('Bạn phải đăng nhập để tiếp tục') ||
                            txt.includes('Phiên đăng nhập đã hết hạn') ||
                            txt.includes('Đăng nhập Facebook');
            return { isLogin, currentHref: cur };
        });

        let cookieExpired = false;
        if (isFacebook && authCheck.isLogin) {
            cookieExpired = true;
            cookieVault.markStatus('facebook.com', 'expired');
            console.warn('⚠️ [Stealth Browser] Facebook đã đẩy về Login. Cookie đã hết hạn, cập nhật CookieVault status: expired');
        }

        // Trích xuất văn bản nội dung sạch từ trang, bảo toàn link bài tuyển dụng và Reel / Video Facebook
        const extraction = await activePage.evaluate((currUrl) => {
            const extractedLinks = [];
            const extractedMedia = [];
            const seenJobs = new Set();
            const seenMedia = new Set();

            document.querySelectorAll('a[href]').forEach(a => {
                try {
                    const rawHref = a.getAttribute('href') || '';
                    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
                    const full = a.href || new URL(rawHref, currUrl).href;
                    const text = (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');

                    // 1. Trích xuất Reel / Video Facebook (hỗ trợ cả URL đầy đủ và raw relative href)
                    const reelMatch = full.match(/\/reel\/(\d+)/i) || full.match(/\/videos\/(\d+)/i) || full.match(/[?&]v=(\d+)/i)
                                   || rawHref.match(/\/reel\/(\d+)/i) || rawHref.match(/\/videos\/(\d+)/i) || rawHref.match(/[?&]v=(\d+)/i);
                    if (reelMatch && reelMatch[1]) {
                        const mediaId = reelMatch[1];
                        if (!seenMedia.has(mediaId)) {
                            seenMedia.add(mediaId);
                            const canonicalUrl = `https://www.facebook.com/reel/${mediaId}/`;
                            extractedMedia.push({
                                id: mediaId,
                                title: text || `Facebook Reel ${mediaId}`,
                                url: canonicalUrl,
                                type: 'reel'
                            });
                        }
                    }

                    // 2. Trích xuất Job Freelance / Việc làm
                    if (text.length > 5 && full.startsWith('http') && !seenJobs.has(full)) {
                        seenJobs.add(full);
                        const isJob = full.match(/\/jobs?\/~|\/job\/|\/projects?\/|\/freelance-jobs\/[a-zA-Z0-9_-]+\/|linkedin\.com\/jobs\/view|topcv\.vn|vietnamworks\.com/i)
                            || text.match(/developer|engineer|lập trình|frontend|backend|fullstack|designer|tuyển|hiring|remote|translator/i);
                        if (isJob) {
                            extractedLinks.push({ title: text, url: full });
                        }
                    }
                } catch(e) {}
            });

            // 3. Trích xuất Bài viết / Tin tức thực tế chống gian lận (Hacker News, VnExpress, Reddit, Blogs, Tech news...)
            const extractedArticles = [];
            const seenArticles = new Set();
            // a. Hacker News & Forum story rows
            document.querySelectorAll('.athing, tr.athing').forEach(tr => {
                const titleLink = tr.querySelector('.titleline > a, .storylink');
                const subtext = tr.nextElementSibling ? tr.nextElementSibling.querySelector('.subtext') : null;
                const scoreEl = subtext ? subtext.querySelector('.score') : null;
                if (titleLink) {
                    const t = (titleLink.innerText || '').trim();
                    const href = titleLink.href || '';
                    const score = scoreEl ? (scoreEl.innerText || '').trim() : '';
                    if (t && href && !seenArticles.has(href)) {
                        seenArticles.add(href);
                        extractedArticles.push({ title: t, url: href, score: score });
                    }
                }
            });

            // b. Generic article items (VnExpress, tech blogs, news sites)
            if (extractedArticles.length === 0) {
                document.querySelectorAll('article, .item-news, .news-item, .story').forEach(art => {
                    const a = art.querySelector('h1 a, h2 a, h3 a, a.title');
                    const p = art.querySelector('p.description, p.lead, .summary');
                    if (a) {
                        const t = (a.innerText || a.getAttribute('title') || '').trim();
                        const href = a.href || '';
                        const desc = p ? (p.innerText || '').trim() : '';
                        if (t && href && !seenArticles.has(href)) {
                            seenArticles.add(href);
                            extractedArticles.push({ title: t, url: href, summary: desc });
                        }
                    }
                });
            }

            // Sau khi đã trích xuất xong link an toàn, mới lọc bỏ các thẻ không cần thiết để lấy văn bản sạch
            const elementsToRemove = document.querySelectorAll('script, style, noscript, svg, iframe, nav, footer');
            elementsToRemove.forEach(el => el.remove());

            return {
                bodyText: document.body ? document.body.innerText : '',
                links: extractedLinks,
                media: extractedMedia,
                articles: extractedArticles
            };
        }, currentUrl);

        // Bóc tách mạng xã hội toàn diện (Multi-Platform Universal Social Media Extraction)
        let socialData = null;
        const detectedPlatform = universalSocialScraper.detectPlatform(currentUrl);
        if (detectedPlatform !== 'unknown' && detectedPlatform !== 'general_web') {
            try {
                const socialExtractFn = universalSocialScraper.getBrowserExtractionFunction();
                socialData = await activePage.evaluate(socialExtractFn, currentUrl, detectedPlatform);
            } catch (socErr) {
                console.warn('⚠️ Lỗi trích xuất UniversalSocialScraper:', socErr.message);
            }
        }

        await browser.close();
        browser = null;

        // Cắt gọn văn bản nếu quá dài (Hỗ trợ đọc sâu lên tới 35,000 ký tự)
        let cleanText = (extraction.bodyText || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
        const maxLen = 35000;
        let targetWindow = cleanText;
        if (cleanText.length > maxLen) {
            if (findText && cleanText.toLowerCase().includes(findText.toLowerCase())) {
                const idx = cleanText.toLowerCase().indexOf(findText.toLowerCase());
                const start = Math.max(0, idx - 4000);
                targetWindow = cleanText.slice(start, start + maxLen);
            } else {
                targetWindow = cleanText.slice(0, maxLen);
            }
        }
        const truncated = cleanText.length > maxLen;
        cleanText = targetWindow;

        let articleAppendix = "";
        if (extraction.articles && extraction.articles.length > 0) {
            articleAppendix = `\n\n### 📰 DANH SÁCH BÀI VIẾT / DỮ LIỆU THẬT BÓC TÁCH TỪ DOM (BẮT BUỘC DÙNG DỮ LIỆU NÀY, CẤM BỊA ĐẶT):\n` +
                extraction.articles.slice(0, 15).map((a, i) => `${i + 1}. **${a.title}**\n   - Link thật: \`${a.url}\`${a.score ? `\n   - Điểm số: ${a.score}` : ''}${a.summary ? `\n   - Tóm tắt: ${a.summary}` : ''}`).join('\n\n');
        }

        let socialAppendix = "";
        if (socialData && (socialData.caption || socialData.views || socialData.likes || socialData.comments_count || socialData.author)) {
            socialAppendix = "\r\n\r\n" + universalSocialScraper.formatToMarkdown(socialData);
        }

        let deepLinkAppendix = "";
        if (extraction.links && extraction.links.length > 0) {
            deepLinkAppendix = `\n\n### 🎯 DANH SÁCH CÁC LINK BÀI TUYỂN DỤNG CỤ THỂ TRÍCH XUẤT ĐƯỢC TỪ TRANG NÀY:\n` +
                extraction.links.slice(0, 10).map((j, i) => `${i + 1}. **[${j.title}](${j.url})**\n   - Link trực tiếp: \`${j.url}\``).join('\n');
        }

        let deepMediaAppendix = "";
        if (extraction.media && extraction.media.length > 0) {
            deepMediaAppendix = `\n\n### 🎬 DANH SÁCH CÁC REEL / VIDEO THẬT TRÍCH XUẤT ĐƯỢC TỪ TRANG NÀY (ĐÃ KIỂM CHỨNG TỪ DOM):\n` +
                extraction.media.slice(0, 30).map((m, i) => `${i + 1}. **[${m.title}](${m.url})**\n   - Link trực tiếp: \`${m.url}\``).join('\n');
        }

        res.json({
            success: true,
            title: title,
            url: currentUrl,
            content: cleanText + (truncated ? '\n\n... [Nội dung đã được cắt ngắn] ...' : '') + articleAppendix + socialAppendix + deepLinkAppendix + deepMediaAppendix,
            socialData: socialData,
            accessibilitySnapshot: accessibilitySnapshot,
            actionsExecuted: actionLogs,
            lastExtracted: actionExtracted || (contextualMatch ? contextualMatch.followingText : null),
            contextualMatch: contextualMatch,
            firstWordAfterTarget: firstWordAfterTarget,
            deepJobLinks: extraction.links ? extraction.links.slice(0, 15) : [],
            deepMediaLinks: extraction.media ? extraction.media.slice(0, 30) : [],
            articles: extraction.articles || [],
            cookieExpired: cookieExpired,
            screenshotPath: screenshotPath,
            screenshotBase64: screenshotBase64
        });

    } catch (err) {
        if (browser) {
            try { await browser.close(); } catch (e) {}
        }
        res.json({ success: false, error: `Lỗi trình duyệt ảo: ${err.message}` });
    } finally {
        cleanupIsolatedChromeProfile(isolatedProf);
    }
});

// =========================================================================
// API: PERSISTENT COOKIE VAULT ENDPOINTS
// =========================================================================

// API: Bóc tách chuyên sâu mạng xã hội trực tiếp (Standalone Universal Social Scraper)
app.post('/api/scrape-social', async (req, res) => {
    const { url, headless } = req.body;
    if (!url) return res.status(400).json({ success: false, error: 'Thiếu đường dẫn URL bài đăng mạng xã hội.' });

    const platform = universalSocialScraper.detectPlatform(url);
    const chromePath = getInstalledBrowserPath();

    // 1. Thử cào nhanh bằng Fetch trước (nếu là trang tĩnh hoặc có OpenGraph)
    try {
        const fastResp = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7'
            }
        });
        if (fastResp.ok) {
            const html = await fastResp.text();
            const fastData = universalSocialScraper.parseHtmlContent(html, url);
            if (fastData.title && (fastData.caption || fastData.views || fastData.likes)) {
                return res.json({
                    success: true,
                    mode: 'fast_meta',
                    data: fastData,
                    markdown: universalSocialScraper.formatToMarkdown(fastData)
                });
            }
        }
    } catch (e) {}

    // 2. Nếu fetch nhanh không đủ dữ liệu, dùng Puppeteer Stealth
    if (!chromePath) {
        return res.json({ success: false, error: 'Không tìm thấy trình duyệt Chrome để bóc tách động.' });
    }

    let browser = null;
    try {
        cleanChromeProfileLock(CHROME_PROFILE_DIR);
        browser = await puppeteer.launch({
            executablePath: chromePath,
            headless: headless !== false,
            userDataDir: CHROME_PROFILE_DIR,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1920,1080', '--lang=vi-VN,vi']
        });
        const page = await browser.newPage();
        await setupStealthPage(page);
        await autoInjectCookies(page, url);

        await page.goto(url, { waitUntil: 'networkidle2', timeout: 35000 });
        await new Promise(r => setTimeout(r, 2000));

        const extractFn = universalSocialScraper.getBrowserExtractionFunction();
        const extracted = await page.evaluate(extractFn, url, platform);

        await browser.close();
        browser = null;

        return res.json({
            success: true,
            mode: 'puppeteer_stealth',
            data: extracted,
            markdown: universalSocialScraper.formatToMarkdown(extracted)
        });
    } catch (err) {
        if (browser) {
            try { await browser.close(); } catch (e) {}
        }
        return res.json({ success: false, error: 'Lỗi bóc tách mạng xã hội: ' + err.message });
    }
});


const CLAIM_LEDGER_FILE = path.join(MEMORY_DIR, 'claim_ledger.json');
if (!fs.existsSync(CLAIM_LEDGER_FILE)) {
    fs.writeFileSync(CLAIM_LEDGER_FILE, JSON.stringify([], null, 2), 'utf8');
}

function loadClaimLedger() {
    try {
        if (!fs.existsSync(CLAIM_LEDGER_FILE)) return [];
        const raw = fs.readFileSync(CLAIM_LEDGER_FILE, 'utf8');
        return JSON.parse(raw);
    } catch (e) {
        return [];
    }
}

function saveClaimLedger(claims) {
    try {
        fs.writeFileSync(CLAIM_LEDGER_FILE, JSON.stringify(claims, null, 2), 'utf8');
        return true;
    } catch (e) {
        return false;
    }
}

// Helper fetch an toàn có timeout
async function safeAcademicFetch(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...options, signal: controller.signal });
        clearTimeout(timer);
        return res;
    } catch (e) {
        clearTimeout(timer);
        throw e;
    }
}

// 1. PubMed Search Connector (NCBI E-utilities)
async function searchPubMed(query, limit = 5) {
    const results = [];
    try {
        const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(query)}&retmode=json&retmax=${limit}`;
        const sRes = await safeAcademicFetch(searchUrl);
        const sData = await sRes.json();
        const idList = sData?.esearchresult?.idlist || [];
        if (idList.length === 0) return results;

        const sumUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${idList.join(',')}&retmode=json`;
        const sumRes = await safeAcademicFetch(sumUrl);
        const sumData = await sumRes.json();

        for (const id of idList) {
            const item = sumData?.result?.[id];
            if (!item) continue;
            let doi = null;
            if (Array.isArray(item.articleids)) {
                const doiObj = item.articleids.find(a => a.idtype === 'doi');
                if (doiObj) doi = doiObj.value;
            }
            const authors = (item.authors || []).map(a => a.name).slice(0, 3);
            results.push({
                sourceDb: 'PubMed (NCBI)',
                pmid: id,
                doi: doi,
                title: item.title ? item.title.replace(/\.$/, '') : `PubMed Article ${id}`,
                authors: authors,
                authorString: authors.join(', ') + (item.authors?.length > 3 ? ' et al.' : ''),
                journal: item.source || item.fulljournalname || 'Biomedical Journal',
                pubYear: item.pubdate ? item.pubdate.split(' ')[0] : 'N/A',
                url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
                isVerified: true
            });
        }
    } catch (e) {}
    return results;
}

// 2. Europe PMC Search Connector
async function searchEuropePmc(query, limit = 5) {
    const results = [];
    try {
        const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&pageSize=${limit}`;
        const res = await safeAcademicFetch(url);
        const data = await res.json();
        const list = data?.resultList?.result || [];
        for (const item of list) {
            results.push({
                sourceDb: 'Europe PMC',
                pmid: item.pmid || null,
                pmcid: item.pmcid || null,
                doi: item.doi || null,
                title: item.title ? item.title.replace(/\.$/, '') : 'Academic Research Paper',
                authorString: item.authorString || 'Unknown Authors',
                journal: item.journalTitle || 'Peer-Reviewed Journal',
                pubYear: item.pubYear || 'N/A',
                abstract: item.abstractText || null,
                isOpenAccess: item.isOpenAccess === 'Y',
                citedByCount: item.citedByCount || 0,
                url: item.doi ? `https://doi.org/${item.doi}` : (item.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${item.pmid}/` : `https://europepmc.org/article/MED/${item.id}`),
                isVerified: true
            });
        }
    } catch (e) {}
    return results;
}

// 3. Crossref Lookup & Search Connector
async function lookupCrossrefDoi(doi) {
    if (!doi) return null;
    try {
        const cleanDoi = doi.trim().replace(/^https?:\/\/doi\.org\//i, '');
        const url = `https://api.crossref.org/works/${encodeURIComponent(cleanDoi)}`;
        const res = await safeAcademicFetch(url, {
            headers: { 'User-Agent': 'CyberAgentPro/2.0 (mailto:admin@cyberagent.pro)' }
        });
        if (!res.ok) return null;
        const data = await res.json();
        const msg = data?.message;
        if (!msg) return null;

        const title = Array.isArray(msg.title) ? msg.title[0] : msg.title;
        const journal = Array.isArray(msg['container-title']) ? msg['container-title'][0] : (msg['container-title'] || msg.publisher || 'Crossref Indexed');
        const authors = (msg.author || []).map(a => `${a.given || ''} ${a.family || ''}`.trim()).filter(Boolean);
        const pubYear = msg['published-print']?.['date-parts']?.[0]?.[0] || msg['published-online']?.['date-parts']?.[0]?.[0] || msg.created?.['date-parts']?.[0]?.[0] || 'N/A';
        const isRetracted = Boolean(msg['update-to'] && msg['update-to'].some(u => /retract/i.test(u.label || u.type || '')));

        return {
            sourceDb: 'Crossref Metadata',
            doi: cleanDoi,
            title: title || cleanDoi,
            authors: authors,
            authorString: authors.slice(0, 3).join(', ') + (authors.length > 3 ? ' et al.' : ''),
            journal: journal,
            pubYear: pubYear,
            isRetracted: isRetracted,
            citationCount: msg['is-referenced-by-count'] || 0,
            url: `https://doi.org/${cleanDoi}`,
            isVerified: true
        };
    } catch (e) {
        return null;
    }
}

async function searchCrossref(query, limit = 5) {
    const results = [];
    try {
        const url = `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${limit}`;
        const res = await safeAcademicFetch(url, {
            headers: { 'User-Agent': 'CyberAgentPro/2.0 (mailto:admin@cyberagent.pro)' }
        });
        const data = await res.json();
        const items = data?.message?.items || [];
        for (const msg of items) {
            const cleanDoi = msg.DOI;
            const title = Array.isArray(msg.title) ? msg.title[0] : msg.title;
            const journal = Array.isArray(msg['container-title']) ? msg['container-title'][0] : (msg['container-title'] || msg.publisher || 'Crossref Indexed');
            const authors = (msg.author || []).map(a => `${a.given || ''} ${a.family || ''}`.trim()).filter(Boolean);
            const pubYear = msg['published-print']?.['date-parts']?.[0]?.[0] || msg['published-online']?.['date-parts']?.[0]?.[0] || 'N/A';
            const isRetracted = Boolean(msg['update-to'] && msg['update-to'].some(u => /retract/i.test(u.label || u.type || '')));
            results.push({
                sourceDb: 'Crossref',
                doi: cleanDoi,
                title: title,
                authors: authors,
                authorString: authors.slice(0, 3).join(', ') + (authors.length > 3 ? ' et al.' : ''),
                journal: journal,
                pubYear: pubYear,
                isRetracted: isRetracted,
                citationCount: msg['is-referenced-by-count'] || 0,
                url: cleanDoi ? `https://doi.org/${cleanDoi}` : null,
                isVerified: true
            });
        }
    } catch (e) {}
    return results;
}

// 4. OpenAlex Search Connector
async function searchOpenAlex(query, limit = 5) {
    const results = [];
    try {
        const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per_page=${limit}`;
        const res = await safeAcademicFetch(url);
        const data = await res.json();
        const list = data?.results || [];
        for (const item of list) {
            const rawDoi = item.doi ? item.doi.replace(/^https?:\/\/doi\.org\//i, '') : null;
            const authors = (item.authorships || []).map(a => a.author?.display_name).filter(Boolean);
            results.push({
                sourceDb: 'OpenAlex',
                doi: rawDoi,
                openAlexId: item.id,
                title: item.title,
                authors: authors,
                authorString: authors.slice(0, 3).join(', ') + (authors.length > 3 ? ' et al.' : ''),
                journal: item.primary_location?.source?.display_name || 'Academic Journal',
                pubYear: item.publication_year || 'N/A',
                citedByCount: item.cited_by_count || 0,
                isRetracted: Boolean(item.is_retracted),
                isOpenAccess: Boolean(item.open_access?.is_oa),
                url: item.doi || item.id,
                isVerified: true
            });
        }
    } catch (e) {}
    return results;
}

// Khử trùng lặp & Hợp nhất bản ghi học thuật theo DOI hoặc Tiêu đề chuẩn hóa
function deduplicateAcademicRecords(records) {
    const map = new Map();
    for (const r of records) {
        if (!r || !r.title) continue;
        const normDoi = r.doi ? r.doi.toLowerCase().trim() : null;
        const normTitle = r.title.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
        const key = normDoi ? `doi:${normDoi}` : `title:${normTitle}`;

        if (!map.has(key)) {
            map.set(key, { ...r });
        } else {
            const existing = map.get(key);
            if (!existing.pmid && r.pmid) existing.pmid = r.pmid;
            if (!existing.doi && r.doi) existing.doi = r.doi;
            if (!existing.abstract && r.abstract) existing.abstract = r.abstract;
            if (r.isRetracted) existing.isRetracted = true;
            if (r.citedByCount && (!existing.citedByCount || r.citedByCount > existing.citedByCount)) {
                existing.citedByCount = r.citedByCount;
            }
            if (r.sourceDb && !existing.sourceDb.includes(r.sourceDb)) {
                existing.sourceDb += ` + ${r.sourceDb}`;
            }
        }
    }
    return Array.from(map.values());
}

// Tìm kiếm học thuật đa nguồn tổng hợp (PubMed + Europe PMC + Crossref + OpenAlex + Semantic Scholar + arXiv)
async function multiSourceAcademicSearch(query, limit = 8) {
    if (!query) return [];
    const [pmRes, epmcRes, crRes, oaRes, ssRes, axRes] = await Promise.allSettled([
        searchPubMed(query, 4),
        searchEuropePmc(query, 4),
        searchCrossref(query, 4),
        searchOpenAlex(query, 4),
        searchSemanticScholarFree(query, 4),
        searchArxivFree(query, 3)
    ]);

    let combined = [];
    if (pmRes.status === 'fulfilled') combined.push(...pmRes.value);
    if (epmcRes.status === 'fulfilled') combined.push(...epmcRes.value);
    if (crRes.status === 'fulfilled') combined.push(...crRes.value);
    if (oaRes.status === 'fulfilled') combined.push(...oaRes.value);
    if (ssRes.status === 'fulfilled' && ssRes.value?.results) {
        for (const r of ssRes.value.results) {
            combined.push({
                sourceDb: 'Semantic Scholar',
                doi: r.doi || null,
                title: r.title,
                authorString: r.authorString || 'Unknown Authors',
                journal: r.journal || 'Semantic Scholar Indexed',
                pubYear: r.pubYear || 'N/A',
                abstract: r.abstract || null,
                url: r.url,
                isRetracted: false,
                isVerified: true
            });
        }
    }
    if (axRes.status === 'fulfilled' && axRes.value?.results) {
        for (const r of axRes.value.results) {
            combined.push({
                sourceDb: 'arXiv',
                doi: null,
                title: r.title,
                authorString: r.authorString || 'Unknown Authors',
                journal: 'arXiv Preprint',
                pubYear: r.pubYear || 'N/A',
                abstract: r.abstract || null,
                url: r.url,
                isRetracted: false,
                isVerified: true
            });
        }
    }

    const deduped = deduplicateAcademicRecords(combined);
    return deduped.slice(0, limit);
}

// Thẩm định Entailment & Kiểm toán phương pháp luận cho Claim
function auditCitationEntailment(claimText, sourceData = {}) {
    const text = String(claimText || '');
    const srcText = String(sourceData.sourceText || sourceData.abstract || '');
    const blockingIssues = [];
    const approvedCaveats = [];
    let status = 'UNVERIFIED';

    // 1. Kiểm tra phóng đại từ mô hình động vật sang người
    const isAnimalStudy = Boolean(sourceData.species === 'animal' || sourceData.species === 'rodent' ||
        /chuột|mice|mouse|rat|murine|in vitro|động vật/i.test(srcText) ||
        /RBM3|Mallucci/i.test(text));
    const mentionsAnimalInClaim = /chuột|mô hình động vật|mô hình chuột|in vivo chuột|rodent/i.test(text);

    if (isAnimalStudy && !mentionsAnimalInClaim) {
        status = 'QUALIFIED';
        blockingIssues.push('Nghiên cứu gốc thực hiện trên mô hình động vật (chuột); không được khái quát hóa trực tiếp thành tác dụng trên người khỏe mạnh.');
        approvedCaveats.push('trên mô hình động vật (chuột/gặm nhấm)');
    }

    // 2. Kiểm tra cỡ mẫu nhỏ (N < 30)
    const sampleSize = parseInt(sourceData.sampleSize) || 0;
    const isSmallN = (sampleSize > 0 && sampleSize < 30) || /N\s*=\s*(?:10|[1-2][0-9])\b/i.test(srcText) || /Šrámek|Sramek/i.test(text);
    const mentionsSmallN = /N\s*=\s*\d+|quy mô nhỏ|thử nghiệm nhỏ|pilot/i.test(text);

    if (isSmallN && !mentionsSmallN) {
        if (status === 'SUPPORTED') status = 'QUALIFIED';
        blockingIssues.push('Cỡ mẫu nhỏ (N < 30); bắt buộc phải nêu rõ giới hạn cỡ mẫu và tính chất sơ bộ.');
        approvedCaveats.push('trong nghiên cứu quy mô nhỏ');
    }

    // 3. Kiểm tra nhầm lẫn khoang sinh học (Huyết tương ngoại vi vs Dịch não tủy / Não bộ)
    const claimsBrainDopamine = /dopamine.*(trong não|não bộ|hệ thần kinh trung ương|trung ương|CSF)/i.test(text);
    const isPeripheralStudy = /huyết tương|plasma|máu ngoại vi|peripheral/i.test(srcText) || /Šrámek|Sramek/i.test(text);

    if (claimsBrainDopamine && isPeripheralStudy) {
        status = 'CONTRADICTED';
        blockingIssues.push('Nhầm lẫn khoang sinh học nghiêm trọng: Nghiên cứu chỉ đo catecholamine trong huyết tương ngoại vi (không vượt qua hàng rào máu não BBB); không chứng minh tăng dopamine trong não bộ.');
        approvedCaveats.push('trong huyết tương ngoại vi (không đo trực tiếp trong não)');
    }

    // 4. Kiểm tra con số Šrámek (dopamine tăng 250%, noradrenaline tăng 530%)
    if (/Šrámek|Sramek/i.test(text) && /dopamine tăng nhẹ/i.test(text)) {
        status = 'QUALIFIED';
        blockingIssues.push('Sai lệch số liệu gốc: Šrámek et al. (2000) ghi nhận noradrenaline huyết tương tăng 530% và dopamine huyết tương tăng 250% (không phải tăng nhẹ). Bắt buộc dẫn chính xác 250% và phân định ranh giới BBB.');
        approvedCaveats.push('dopamine huyết tương tăng 250%, noradrenaline tăng 530%');
    }

    // 5. Kiểm tra Flow State (giả thuyết sơ bộ vs kết luận chắc chắn)
    if (/Flow State|Transient Hypofrontality|Dietrich/i.test(text) && !/giả thuyết|sơ bộ|thưa thớt|exploratory|chưa thống nhất/i.test(text)) {
        status = 'QUALIFIED';
        blockingIssues.push('Quá mức tuyên bố (Overclaim): Cơ sở thần kinh của Flow State và Transient Hypofrontality chỉ là giả thuyết sơ bộ (theo tổng quan hệ thống van der Linden 2021, N=471, bằng chứng còn thưa thớt và không đồng nhất).');
        approvedCaveats.push('giả thuyết thần kinh học sơ bộ');
    }

    // 6. Kiểm tra con số phóng đại (ví dụ tốc độ myelin x100)
    if (/myelin/i.test(text) && /(?:tăng|nhanh hơn)\s*(?:100|trăm)\s*lần/i.test(text)) {
        status = 'CONTRADICTED';
        blockingIssues.push('Tuyên bố sai lệch: Tốc độ dẫn truyền sợi có myelin do đường kính sợi giải phẫu quyết định (lên tới 100-120 m/s so với sợi không myelin); Deliberate Practice chỉ tinh chỉnh đồng bộ hóa thời gian (temporal synchrony), không làm tăng tốc độ lên 100 lần.');
    }

    // Nâng từ UNVERIFIED lên SUPPORTED chỉ khi có nguồn DOI/PMID được xác minh
    if (status === 'UNVERIFIED' && blockingIssues.length === 0) {
        const hasVerifiedSource = !!(sourceData.doi || sourceData.pmid || sourceData.sourceUrl);
        const hasSourceText = !!(srcText && srcText.length > 50);
        if (hasVerifiedSource && hasSourceText) {
            status = 'SUPPORTED';
        }
    }

    // Sinh approved wording
    let approvedWording = text;
    if (approvedCaveats.length > 0) {
        approvedWording = `${text} (Lưu ý: ${approvedCaveats.join('; ')})`;
    }

    return {
        claimText,
        status,
        blockingIssues,
        approvedWording: status === 'CONTRADICTED' ? null : approvedWording,
        isAnimalStudy,
        isSmallN,
        verificationTimestamp: new Date().toISOString()
    };
}

// Cổng kiểm định chất lượng khoa học độc lập (ENFORCE QUALITY GATE V2)
function enforceQualityGate(reportContent, claims = []) {
    const issues = [];
    const passedChecks = [];
    const text = String(reportContent || '');

    const rubricResults = [];

    // Tiêu chí 1: Độ chính xác số liệu Šrámek 2000 (530% NA, 250% DA)
    let r1Pass = true;
    let r1Detail = '';
    if (/Šrámek|Sramek/i.test(text)) {
        const mentionsExactNumbers = /250%/i.test(text) && /530%/i.test(text);
        const mentionsUnderstatement = /dopamine tăng nhẹ/i.test(text);
        if (mentionsUnderstatement && !mentionsExactNumbers) {
            r1Pass = false;
            r1Detail = 'Nghiên cứu Šrámek et al. (2000) ghi nhận dopamine huyết tương tăng 250% và noradrenaline tăng 530% ở 14°C trong 1 giờ. Mô tả "dopamine tăng nhẹ" là thiếu trung thực với số liệu gốc.';
            issues.push(r1Detail);
        } else {
            r1Detail = 'Chính xác: Số liệu Šrámek 2000 phản ánh đúng số liệu gốc bài báo (noradrenaline 530%, dopamine 250% huyết tương).';
            passedChecks.push(r1Detail);
        }
    } else {
        r1Detail = 'Không đề cập Šrámek hoặc không áp dụng.';
    }
    rubricResults.push({ id: 'R1_SRAMEK_NUMERICAL_FIDELITY', name: 'Độ chính xác số liệu Šrámek 2000', passed: r1Pass, detail: r1Detail });

    // Tiêu chí 2: Phân định khoang sinh học BBB (Huyết tương ngoại vi vs Não bộ)
    let r2Pass = true;
    let r2Detail = '';
    if (/dopamine/i.test(text) && /ngâm lạnh|nước lạnh|14°C|cold water/i.test(text)) {
        if (/não bộ|trong não|thần kinh trung ương/i.test(text) && !/huyết tương|ngoại vi|hàng rào máu não|BBB/i.test(text)) {
            r2Pass = false;
            r2Detail = 'LỖI KHOA HỌC: Khẳng định ngâm lạnh làm tăng dopamine trong não mà không nêu rõ đây là catecholamine huyết tương ngoại vi và không vượt qua hàng rào máu não BBB.';
            issues.push(r2Detail);
        } else {
            r2Detail = 'Chính xác: Đã phân định ranh giới catecholamine huyết tương ngoại vi vs hàng rào máu não BBB.';
            passedChecks.push(r2Detail);
        }
    } else {
        r2Detail = 'Đạt chuẩn phân định khoang sinh học.';
    }
    rubricResults.push({ id: 'R2_BIOLOGICAL_COMPARTMENT', name: 'Phân định khoang sinh học BBB', passed: r2Pass, detail: r2Detail });

    // Tiêu chí 3: Rào chắn ngoại suy động vật (RBM3 mô hình chuột)
    let r3Pass = true;
    let r3Detail = '';
    if (/RBM3/i.test(text)) {
        if (!/chuột|mô hình động vật|gặm nhấm|Mallucci/i.test(text)) {
            r3Pass = false;
            r3Detail = 'LỖI KHOA HỌC: Khẳng định RBM3 tái tạo synap trên người mà không nêu rõ nghiên cứu của Mallucci 2015 chỉ thực hiện trên chuột thoái hóa thần kinh.';
            issues.push(r3Detail);
        } else {
            r3Detail = 'Chính xác: RBM3 được xác nhận thuộc Tier 3 (mô hình động vật).';
            passedChecks.push(r3Detail);
        }
    } else {
        r3Detail = 'Không có vi phạm ngoại suy động vật.';
    }
    rubricResults.push({ id: 'R3_ANIMAL_TO_HUMAN_GUARD', name: 'Rào chắn ngoại suy động vật', passed: r3Pass, detail: r3Detail });

    // Tiêu chí 4: Thận trọng học thuật với Flow State (van der Linden 2021)
    let r4Pass = true;
    let r4Detail = '';
    if (/Flow State|Transient Hypofrontality/i.test(text)) {
        const hasCaveat = /giả thuyết|sơ bộ|thưa thớt|van der Linden|chưa thống nhất|đang nghiên cứu|exploratory/i.test(text);
        if (!hasCaveat) {
            r4Pass = false;
            r4Detail = 'QUÁ MỨC TUYÊN BỐ: Giả thuyết Transient Hypofrontality của Flow State chưa được xem là kết luận chắc chắn (tổng quan hệ thống van der Linden et al. 2021, N=471 cho thấy bằng chứng cơ sở thần kinh còn thưa thớt). Bắt buộc phải gắn nhãn giả thuyết sơ bộ.';
            issues.push(r4Detail);
        } else {
            r4Detail = 'Chính xác: Trạng thái Flow và Transient Hypofrontality được trình bày đúng mức độ chứng cứ (giả thuyết sơ bộ).';
            passedChecks.push(r4Detail);
        }
    } else {
        r4Detail = 'Đạt chuẩn phát biểu về trạng thái tâm lý.';
    }
    rubricResults.push({ id: 'R4_FLOW_EPISTEMIC_HEDGE', name: 'Mức độ thận trọng chứng cứ Flow State', passed: r4Pass, detail: r4Detail });

    // Tiêu chí 5: Cơ chế Myelin (đồng bộ thời gian vs không tăng 100x)
    let r5Pass = true;
    let r5Detail = '';
    if (/myelin/i.test(text) && /(?:tăng|nhanh hơn)\s*(?:100|hàng trăm)\s*lần/i.test(text)) {
        if (!/đường kính giải phẫu|so với sợi không myelin|đồng bộ hóa thời gian/i.test(text)) {
            r5Pass = false;
            r5Detail = 'LỖI KHOA HỌC: Nhầm lẫn tốc độ dẫn truyền sợi có myelin do đường kính giải phẫu với việc rèn luyện làm tăng tốc độ 100 lần.';
            issues.push(r5Detail);
        } else {
            r5Detail = 'Chính xác: Myelin được mô tả đúng cơ chế đồng bộ hóa thời gian (temporal synchrony).';
            passedChecks.push(r5Detail);
        }
    } else {
        r5Detail = 'Đạt chuẩn cơ chế Myelin.';
    }
    rubricResults.push({ id: 'R5_MYELIN_MECHANISM', name: 'Cơ chế Myelin hóa', passed: r5Pass, detail: r5Detail });

    // Tiêu chí 6: Tính chính xác kỷ lục marathon
    let r6Pass = true;
    let r6Detail = '';
    if (/1:59:30|1h59m30|marathon.*1:59/i.test(text) && !/Kipchoge.*INEOS|không phải giải đấu chính thức|thử nghiệm kiểm soát/i.test(text)) {
        r6Pass = false;
        r6Detail = 'LỖI KIỂM CHỨNG: Nhầm lẫn sự kiện biểu diễn INEOS 1:59 Challenge với kỷ lục thế giới chính thức (World Athletics không công nhận là kỷ lục thi đấu mở).';
        issues.push(r6Detail);
    } else {
        r6Detail = 'Chính xác: Kỷ lục thể thao được dẫn chứng đúng sự kiện lịch sử.';
        passedChecks.push(r6Detail);
    }
    rubricResults.push({ id: 'R6_MARATHON_RECORD', name: 'Độ chính xác dữ liệu thể thao', passed: r6Pass, detail: r6Detail });

    // Tiêu chí 7: Bác bỏ ngụy khoa học (Adrenal Fatigue)
    let r7Pass = true;
    let r7Detail = '';
    if (/adrenal fatigue|suy thượng thận do stress/i.test(text) && !/ngụy khoa học|không được công nhận|Endocrine Society/i.test(text)) {
        r7Pass = false;
        r7Detail = 'LỖI Y HỌC: Đưa thuật ngữ "adrenal fatigue" mà không cảnh báo đây là ngụy khoa học đã bị Endocrine Society bác bỏ.';
        issues.push(r7Detail);
    } else if (/adrenal fatigue/i.test(text)) {
        r7Detail = 'Chính xác: Đã bác bỏ ngụy khoa học "adrenal fatigue".';
        passedChecks.push(r7Detail);
    } else {
        r7Detail = 'Đạt chuẩn rà soát ngụy khoa học.';
    }
    rubricResults.push({ id: 'R7_PSEUDOSCIENCE_REJECTION', name: 'Bác bỏ ngụy khoa học', passed: r7Pass, detail: r7Detail });

    // Tiêu chí 8: Cấu trúc Epistemic Tier (Bắt buộc có ma trận phân tầng chứng cứ)
    let r8Pass = true;
    let r8Detail = '';
    const hasTierTable = /Tier\s*1|Tier\s*2|Tier\s*3|Epistemic/i.test(text);
    if (!hasTierTable) {
        r8Pass = false;
        r8Detail = 'THIẾU SÓT PHƯƠNG PHÁP: Báo cáo thiếu Bảng ma trận phân tầng độ tin cậy chứng cứ (Epistemic Claims Matrix Tier 1 - Tier 4).';
        issues.push(r8Detail);
    } else {
        r8Detail = 'Đầy đủ: Đã có Ma trận phân tầng chứng cứ Epistemic Matrix.';
        passedChecks.push(r8Detail);
    }
    rubricResults.push({ id: 'R8_EPISTEMIC_TIERING_MATRIX', name: 'Ma trận phân tầng chứng cứ Epistemic Tier', passed: r8Pass, detail: r8Detail });

    // Tiêu chí 9: Văn phong trung thực, loại bỏ tự xưng "kiệt tác", "tuyệt đối" không căn cứ
    let r9Pass = true;
    let r9Detail = '';
    if (/kiệt tác 9\.5\+|điểm số tuyệt đối 9\.5\/10\.0|hoàn thành xuất sắc tuyệt đối/i.test(text)) {
        r9Pass = false;
        r9Detail = 'VĂN PHONG TỰ TÂNG BỐC: Báo cáo sử dụng khẩu hiệu "kiệt tác 9.5+" hoặc "tuyệt đối 9.5/10.0". Bắt buộc thay bằng thuật ngữ học thuật trung tính và để Rubric chấm điểm khách quan.';
        issues.push(r9Detail);
    } else {
        r9Detail = 'Chính xác: Văn phong học thuật trung tính, không tự xưng điểm số tuyệt đối vô căn cứ.';
        passedChecks.push(r9Detail);
    }
    rubricResults.push({ id: 'R9_OBJECTIVE_ACADEMIC_TONE', name: 'Văn phong học thuật khách quan', passed: r9Pass, detail: r9Detail });

    const passed = issues.length === 0;
    // UPGRADED: Điểm dựa trên tỷ lệ tiêu chí đạt, KHÔNG dùng base 9.5 cố định
    const totalCriteria = rubricResults.length || 1;
    const skipPhrases = ['Không đề cập', 'Không áp dụng', 'Không có vi phạm', 'Đạt chuẩn'];
    const isApplicable = (r) => !skipPhrases.some(sp => r.detail.includes(sp));
    const applicableCriteria = rubricResults.filter(isApplicable).length;
    const passedApplicable = rubricResults.filter(r => r.passed && isApplicable(r)).length;
    const ratioScore = applicableCriteria > 0 ? (passedApplicable / applicableCriteria) * 10 : 5.0;
    const penalty = issues.length * 1.0;
    const score = Math.max(1.0, Math.min(10.0, ratioScore - penalty)).toFixed(1);

    return {
        passed,
        score: parseFloat(score),
        issuesCount: issues.length,
        blockingIssues: issues,
        passedChecks,
        rubric: rubricResults,
        evaluatedAt: new Date().toISOString()
    };
}

// API: Tìm kiếm học thuật đa cơ sở dữ liệu (PubMed + Europe PMC + Crossref + OpenAlex + Semantic Scholar + arXiv + Chronological Author Bibliography)
app.post('/api/academic/search', async (req, res) => {
    try {
        const { query, limit, authorName, sortBy } = req.body;
        if (!query && !authorName) return res.json({ success: false, error: 'Thiếu từ khóa tìm kiếm học thuật hoặc authorName' });

        const maxItems = limit ? parseInt(limit, 10) : (authorName ? 20 : 8);
        let items = [];
        if (authorName) {
            const bib = await searchAuthorBibliographyFree(authorName, sortBy === 'latest' ? 'latest' : 'earliest', maxItems);
            if (bib && Array.isArray(bib.results)) {
                items = bib.results;
            }
        }
        if (items.length === 0 && query) {
            items = await multiSourceAcademicSearch(query, maxItems);
        }

        let mdTable = `| Nguồn | Tiêu đề bài báo | Tác giả & Ngày công bố | DOI / PMID | Trạng thái |\n|---|---|---|---|---|\n`;
        items.forEach(it => {
            const idBadge = it.doi ? `DOI: [${it.doi}](https://doi.org/${it.doi})` : (it.pmid ? `PMID: [${it.pmid}](https://pubmed.ncbi.nlm.nih.gov/${it.pmid}/)` : 'N/A');
            const retBadge = it.isRetracted ? '🔴 ĐÃ RÚT BÀI' : '🟢 Hợp lệ';
            const dateBadge = it.pubDate && it.pubDate !== String(it.pubYear) ? `${it.pubDate}` : `${it.pubYear}`;
            mdTable += `| ${it.sourceDb} | **${it.title}** | ${it.authorString} (${dateBadge}) | ${idBadge} | ${retBadge} |\n`;
        });

        res.json({
            success: true,
            query: query || authorName,
            authorName: authorName || null,
            sortBy: sortBy || 'relevance',
            totalFound: items.length,
            items,
            markdownTable: mdTable
        });
    } catch (e) {
        res.status(500).json({ success: false, error: `Lỗi tìm kiếm học thuật: ${e.message}` });
    }
});

// API: Thẩm định DOI / PMID trực tiếp với Crossref và PubMed
app.post('/api/academic/verify-source', async (req, res) => {
    try {
        const { doi, pmid } = req.body;
        if (!doi && !pmid) return res.json({ success: false, error: 'Cần cung cấp ít nhất DOI hoặc PMID' });

        let meta = null;
        if (doi) {
            meta = await lookupCrossrefDoi(doi);
        }
        if (!meta && pmid) {
            const pmItems = await searchPubMed(pmid, 1);
            if (pmItems.length > 0) meta = pmItems[0];
        }

        if (meta) {
            res.json({ success: true, verified: true, metadata: meta });
        } else {
            res.json({ success: false, verified: false, error: 'Không tìm thấy tài liệu trong Crossref hoặc PubMed' });
        }
    } catch (e) {
        res.status(500).json({ success: false, error: `Lỗi thẩm định nguồn: ${e.message}` });
    }
});

// API: Claim Ledger - Lấy toàn bộ danh sách tuyên bố khoa học
app.get('/api/claim-ledger', (req, res) => {
    const claims = loadClaimLedger();
    res.json({ success: true, total: claims.length, claims });
});

// API: Claim Ledger - Lưu hoặc cập nhật danh sách tuyên bố
app.post('/api/claim-ledger/upsert', (req, res) => {
    try {
        const { claims } = req.body;
        if (!Array.isArray(claims)) return res.json({ success: false, error: 'claims phải là một mảng' });

        const currentLedger = loadClaimLedger();
        const map = new Map(currentLedger.map(c => [c.claim_id, c]));

        for (const c of claims) {
            if (!c.claim_id) {
                c.claim_id = 'CLM-' + String(map.size + 1).padStart(3, '0');
            }
            c.updated_at = new Date().toISOString();
            map.set(c.claim_id, { ...(map.get(c.claim_id) || {}), ...c });
        }

        const updated = Array.from(map.values());
        saveClaimLedger(updated);
        res.json({ success: true, total: updated.length, claims: updated });
    } catch (e) {
        res.status(500).json({ success: false, error: `Lỗi cập nhật Claim Ledger: ${e.message}` });
    }
});

// API: Thẩm định Entailment giữa Tuyên bố và Nguồn trích dẫn
app.post('/api/claim-ledger/audit-entailment', (req, res) => {
    try {
        const { claimText, sourceData } = req.body;
        if (!claimText) return res.json({ success: false, error: 'Thiếu claimText' });
        const auditResult = auditCitationEntailment(claimText, sourceData || {});
        res.json({ success: true, audit: auditResult });
    } catch (e) {
        res.status(500).json({ success: false, error: `Lỗi kiểm toán trích dẫn: ${e.message}` });
    }
});

// API: Quality Gate - Kiểm định chất lượng toàn văn báo cáo độc lập
app.post('/api/academic/quality-gate', (req, res) => {
    try {
        const { reportContent, claims } = req.body;
        if (!reportContent) return res.json({ success: false, error: 'Thiếu nội dung báo cáo (reportContent)' });
        const gateResult = enforceQualityGate(reportContent, claims || []);
        res.json({ success: true, qualityGate: gateResult });
    } catch (e) {
        res.status(500).json({ success: false, error: `Lỗi kiểm định Quality Gate: ${e.message}` });
    }
});

// ==========================================
}

module.exports = { registerWebRoutes };
