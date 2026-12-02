/**
 * routes/files.js
 * File I/O, chunk editing, snapshots, rollback, artifact search, preview & workspace routes.
 */
const fs = require('fs');
const path = require('path');

const ARTIFACT_SEARCH_STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'which', 'were', 'was', 'are',
    'have', 'has', 'had', 'not', 'but', 'into', 'than', 'then', 'when', 'where', 'who', 'whom',
    'whose', 'why', 'how', 'all', 'any', 'both', 'each', 'more', 'most', 'other', 'some', 'such',
    'only', 'own', 'same', 'too', 'very', 'can', 'will', 'just', 'should', 'now', 'also',
    'in', 'on', 'at', 'by', 'to', 'of', 'as', 'is', 'it', 'be', 'or', 'an', 'a', 'no', 'so'
]);

/**
 * Search a saved text artifact using exact phrase matching (with spaced sampling across long documents)
 * and automatic multi-word co-occurrence fallback when exact phrase yields no hits.
 */
function searchArtifactContent(content, kw, { maxSnippets = 12, contextRadius = 420 } = {}) {
    const cleanKw = String(kw || '').trim();
    if (!cleanKw) {
        return {
            matchesCount: 0,
            totalMatches: 0,
            matchMode: 'preview',
            snippets: [content.slice(0, 1500)]
        };
    }

    const lower = content.toLowerCase();
    const lkw = cleanKw.toLowerCase();
    const snippets = [];
    const seenAnchors = [];

    const PAGE_MARKER_RE = /---\s*\[?(?:Page|TRANG)\s+(\d+)(?:\s*\|[^\]]*)?\]?\s*---/gi;

    const findNearestPageLabel = (pos) => {
        const lookback = content.slice(Math.max(0, pos - 12000), pos + 60);
        const pageMatches = [...lookback.matchAll(new RegExp(PAGE_MARKER_RE.source, 'gi'))];
        if (pageMatches.length > 0) {
            return `PDF Page ${pageMatches[pageMatches.length - 1][1]}`;
        }
        return undefined;
    };

    const addSnippet = (anchor, spanLen, extra = {}, customStart = null, customEnd = null) => {
        if (seenAnchors.some(prev => Math.abs(prev - anchor) < 350)) return false;
        seenAnchors.push(anchor);
        const start = customStart !== null ? Math.max(0, customStart) : Math.max(0, anchor - contextRadius);
        const end = customEnd !== null ? Math.min(content.length, customEnd) : Math.min(content.length, anchor + spanLen + contextRadius);
        const pageLabel = findNearestPageLabel(anchor);
        snippets.push({
            matchIndex: anchor,
            ...(pageLabel ? { pageMarker: pageLabel } : {}),
            ...extra,
            snippet: `... ${content.slice(start, end).trim()} ...`
        });
        return true;
    };

    const appendPrintedPageCandidates = (pageNumStr, limitAdds = 3) => {
        const headerStandaloneRe = new RegExp(`^\\s*${pageNumStr}\\s*$`);
        const headerEdgeRe = new RegExp(`(?:^\\s*${pageNumStr}(?:\\s{1,}|$)|(?:^|\\s)${pageNumStr}\\s*$)`);
        const markers = [];
        const re = new RegExp(PAGE_MARKER_RE.source, 'gi');
        let m;
        while ((m = re.exec(content)) !== null) {
            markers.push({ pos: m.index, len: m[0].length, pdfPage: m[1] });
        }
        let added = 0;
        for (let i = 0; i < markers.length && snippets.length < maxSnippets && added < limitAdds; i++) {
            const segStart = markers[i].pos;
            const bodyStart = segStart + markers[i].len;
            const segEnd = i + 1 < markers.length ? markers[i + 1].pos : content.length;
            const nonEmptyLines = content
                .slice(bodyStart, segEnd)
                .split(/\r?\n/)
                .map(l => l.trim())
                .filter(Boolean);
            const edgeLines = [
                ...nonEmptyLines.slice(0, 2),
                ...nonEmptyLines.slice(-2)
            ];
            if (edgeLines.some(ln => headerStandaloneRe.test(ln) || headerEdgeRe.test(ln))) {
                const pageEndCap = Math.min(segEnd, segStart + 3400);
                if (addSnippet(segStart, 40, { printedPageCandidate: pageNumStr }, segStart, pageEndCap)) {
                    added++;
                }
            }
        }
    };

    const pageQueryMatch = cleanKw.match(/^(?:printed\s+)?page\s+(\d{1,4})$/i);

    // 1. Exact phrase / substring scan (dedup distinct passages >= 350 chars apart so dense sections don't waste slots)
    const exactPositions = [];
    let totalRawMatches = 0;
    let idx = 0;
    const stepAdvance = Math.max(1, lkw.length + 50);
    while (totalRawMatches < 2000) {
        const found = lower.indexOf(lkw, idx);
        if (found === -1) break;
        totalRawMatches++;
        if (exactPositions.length === 0 || (found - exactPositions[exactPositions.length - 1]) >= 350) {
            exactPositions.push(found);
        }
        idx = found + stepAdvance;
    }

    if (exactPositions.length > 0) {
        let selectedPositions = exactPositions;
        if (exactPositions.length > maxSnippets) {
            const earlyCount = Math.max(1, Math.min(8, maxSnippets - 4));
            const lateSlots = maxSnippets - earlyCount;
            const early = exactPositions.slice(0, earlyCount);
            const rest = exactPositions.slice(earlyCount);
            const late = [];
            for (let i = 0; i < lateSlots; i++) {
                const restIdx = Math.min(rest.length - 1, Math.floor(((i + 0.5) * rest.length) / lateSlots));
                const pos = rest[restIdx];
                if (!late.includes(pos) && !early.includes(pos)) late.push(pos);
            }
            selectedPositions = [...early, ...late];
        }

        for (const pos of selectedPositions) {
            if (snippets.length >= maxSnippets) break;
            addSnippet(pos, cleanKw.length);
        }

        if (pageQueryMatch && snippets.length < maxSnippets) {
            appendPrintedPageCandidates(pageQueryMatch[1], 3);
        }

        return {
            matchesCount: snippets.length,
            totalMatches: totalRawMatches,
            matchMode: exactPositions.length > maxSnippets ? 'exact_sampled' : 'exact',
            snippets
        };
    }

    let printedAddedCount = 0;
    if (pageQueryMatch) {
        appendPrintedPageCandidates(pageQueryMatch[1], 3);
        printedAddedCount = snippets.length;
    }

    // 2. Multi-word co-occurrence fallback when exact phrase yields 0 hits
    const rawTokens = cleanKw
        .split(/[\s,;|/]+/)
        .map(t => t.replace(/^["'`()[\]{}<>.:!?]+|["'`()[\]{}<>.:!?]+$/g, '').toLowerCase())
        .filter(Boolean);
    const dedupTokens = [...new Set(rawTokens)];
    const contentTokens = dedupTokens.filter(t => !ARTIFACT_SEARCH_STOPWORDS.has(t));
    const tokens = contentTokens.length >= 2 ? contentTokens : dedupTokens;

    if (tokens.length < 2) {
        return {
            matchesCount: snippets.length,
            totalMatches: snippets.length,
            matchMode: snippets.length > 0 ? 'printed_page' : 'none',
            snippets
        };
    }

    const tokenPositions = [];
    for (const tok of tokens) {
        const positions = [];
        let pos = 0;
        while (positions.length < 800) {
            const found = lower.indexOf(tok, pos);
            if (found === -1) break;
            positions.push(found);
            pos = found + Math.max(1, tok.length);
        }
        if (positions.length > 0) {
            tokenPositions.push({ token: tok, positions });
        }
    }

    const minDistinctRequired = Math.min(tokens.length, 2);
    if (tokenPositions.length < minDistinctRequired) {
        return {
            matchesCount: snippets.length,
            totalMatches: snippets.length,
            matchMode: snippets.length > 0 ? 'printed_page' : 'cooccurrence',
            snippets
        };
    }

    tokenPositions.sort((a, b) => a.positions.length - b.positions.length);
    const anchorSet = new Set();
    for (let i = 0; i < tokenPositions.length; i++) {
        if (i < 2 || tokenPositions[i].positions.length <= 150) {
            for (const p of tokenPositions[i].positions) {
                anchorSet.add(p);
            }
        }
    }

    const sortedAnchors = [...anchorSet].sort((a, b) => a - b);
    const windowRadius = 380;
    const candidates = [];
    let lastAnchor = -Infinity;

    for (const anchor of sortedAnchors) {
        if (anchor - lastAnchor < 80) continue;
        lastAnchor = anchor;

        const wStart = Math.max(0, anchor - windowRadius);
        const wEnd = Math.min(content.length, anchor + windowRadius);
        const sliceLower = lower.slice(wStart, wEnd);

        const matchedTerms = [];
        let totalHits = 0;
        let minPosInSlice = sliceLower.length;
        let maxPosInSlice = 0;

        for (const { token } of tokenPositions) {
            let p = sliceLower.indexOf(token);
            if (p !== -1) {
                matchedTerms.push(token);
                while (p !== -1 && totalHits < 30) {
                    totalHits++;
                    if (p < minPosInSlice) minPosInSlice = p;
                    if (p + token.length > maxPosInSlice) maxPosInSlice = p + token.length;
                    p = sliceLower.indexOf(token, p + Math.max(1, token.length));
                }
            }
        }

        if (matchedTerms.length >= minDistinctRequired) {
            const tightSpan = Math.max(1, maxPosInSlice - minPosInSlice);
            const score = matchedTerms.length * 100000 + totalHits * 500 - tightSpan;
            candidates.push({ anchor, matchedTerms, score });
        }
    }

    candidates.sort((a, b) => b.score - a.score || a.anchor - b.anchor);

    for (const cand of candidates) {
        if (snippets.length >= maxSnippets) break;
        addSnippet(cand.anchor, 0, { matchedTerms: cand.matchedTerms });
    }

    const mode = printedAddedCount > 0
        ? (snippets.length > printedAddedCount ? 'printed_page+cooccurrence' : 'printed_page')
        : 'cooccurrence';

    return {
        matchesCount: snippets.length,
        totalMatches: Math.max(snippets.length, candidates.length),
        matchMode: mode,
        snippets
    };
}

function registerFileRoutes(app, ctx) {
    const {
        BASE_DIR, GEMINI_OUTPUT_DIR, SNAPSHOTS_DIR, SNAPSHOT_NAME_PATTERN,
        assertSafePath, getTodayOutputDir, rejectPathTraversal, resolvePath,
        createSnapshot, validateFileSyntax, escapeHtmlServer
    } = ctx;

// Ghi file toàn phần (Có Snapshot & Kiểm tra cú pháp tự động)
app.post(['/api/save-file', '/api/write-file'], (req, res) => {
    try {
        let { filePath, fileName, content } = req.body;
        const target = filePath || fileName || 'output.txt';
        if (rejectPathTraversal(target, res)) return;
        const fullPath = resolvePath(target, true);
        if (!assertSafePath(fullPath, res)) return; // Chặn path traversal

        const dir = path.dirname(fullPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        // Tự động tạo snapshot nếu file đã tồn tại trước đó
        let snapshot = null;
        if (fs.existsSync(fullPath)) {
            snapshot = createSnapshot(fullPath);
        }

        // Kiểm tra cú pháp trước khi lưu
        const syntaxCheck = validateFileSyntax(fullPath, content || '');
        let syntaxWarning = null;
        if (!syntaxCheck.valid) {
            syntaxWarning = `⚠️ CẢNH BÁO LỖI CÚ PHÁP: ${syntaxCheck.error}`;
            console.warn(`[Pre-flight Syntax] ${fullPath} có lỗi: ${syntaxCheck.error}`);
        }

        // 🛡️ CHỐNG BỊA ĐẶT DỮ LIỆU & STRICT GROUNDING VALIDATOR
        // Ngăn chặn AI lười biếng nhồi dữ liệu mẫu / mock data vào file kết quả cào web
        const isDataFile = target.includes('output') || target.endsWith('.json') || target.endsWith('.csv');
        if (isDataFile && content) {
            const isMockPattern = /(https:\/\/news\.ycombinator\.com\/item\?id=[1-5]\b|The Future of AI 2026|Quantum Computing Breakthrough|dummy_url|example\.com\/placeholder)/i.test(content);
            if (isMockPattern) {
                return res.json({
                    success: false,
                    error: `❌ [STRICT GROUNDING ERROR] Phát hiện dữ liệu giả lập/mock data trong nội dung ghi file ('item?id=1..5', 'The Future of AI 2026',...). Bạn BẮT BUỘC phải dùng dữ liệu THỰC TẾ trích xuất từ BROWSE_WEB (danh sách bài viết và URL thật trong trường articles). Hãy gọi BROWSE_WEB để lấy dữ liệu thật!`
                });
            }
        }

        fs.writeFileSync(fullPath, content || '', 'utf8');

        // Đồng bộ lưu thêm vào thư mục output ngày của Gemini nếu fullPath nằm trong BASE_DIR/output
        try {
            if (fullPath.startsWith(path.resolve(BASE_DIR, 'output'))) {
                const rel = path.relative(path.resolve(BASE_DIR, 'output'), fullPath);
                const geminiPath = path.resolve(getTodayOutputDir(), 'output', rel);
                const gDir = path.dirname(geminiPath);
                if (!fs.existsSync(gDir)) fs.mkdirSync(gDir, { recursive: true });
                fs.writeFileSync(geminiPath, content || '', 'utf8');
            }
        } catch (syncErr) {}

        res.json({
            success: true,
            message: `Đã lưu file thành công: ${path.basename(fullPath)} tại ${path.relative(BASE_DIR, fullPath)}` + (syntaxWarning ? `\n${syntaxWarning}` : ''),
            fullPath: fullPath,
            fileName: path.basename(fullPath),
            dateFolder: path.basename(path.dirname(fullPath)),
            size: Buffer.byteLength(content || '', 'utf8'),
            snapshotId: snapshot ? snapshot.snapshotId : null,
            syntaxValid: syntaxCheck.valid,
            syntaxError: syntaxCheck.valid ? null : syntaxCheck.error,
            syntaxWarning: syntaxWarning
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi ghi file: ${err.message}` });
    }
});

// Chỉnh sửa từng khối mã chính xác (Surgical Diff / Search & Replace)
app.post('/api/edit-file-chunk', (req, res) => {
    try {
        let { filePath, targetContent, replacementContent, allowMultiple } = req.body;
        if (!filePath) return res.json({ success: false, error: 'Thiếu đường dẫn file (filePath)' });
        if (targetContent === undefined || targetContent === null) {
            return res.json({ success: false, error: 'Thiếu đoạn code cần thay thế (targetContent)' });
        }
        if (replacementContent === undefined || replacementContent === null) {
            replacementContent = '';
        }
        if (rejectPathTraversal(filePath, res)) return;

        const fullPath = resolvePath(filePath);
        if (!assertSafePath(fullPath, res)) return; // Chặn path traversal
        if (!fs.existsSync(fullPath)) {
            return res.json({ success: false, error: `File không tồn tại: ${fullPath}` });
        }

        const currentContent = fs.readFileSync(fullPath, 'utf8');

        // Chuẩn hóa ký tự xuống dòng để tìm kiếm chính xác bất kể CRLF hay LF
        const normalizeNewlines = (str) => str.replace(/\r\n/g, '\n');
        const normCurrent = normalizeNewlines(currentContent);
        const normTarget = normalizeNewlines(targetContent);

        const index = normCurrent.indexOf(normTarget);
        if (index === -1) {
            return res.json({
                success: false,
                error: `Không tìm thấy đoạn mã mục tiêu (targetContent) trong file ${path.basename(fullPath)}. Hãy gọi READ_FILE để lấy đúng ký tự, khoảng trắng và dấu thụt lề.`
            });
        }

        if (!allowMultiple) {
            const secondIndex = normCurrent.indexOf(normTarget, index + normTarget.length);
            if (secondIndex !== -1) {
                return res.json({
                    success: false,
                    error: `Đoạn mã mục tiêu xuất hiện nhiều hơn 1 lần trong file. Hãy mở rộng thêm các dòng ngữ cảnh xung quanh để xác định vị trí duy nhất, hoặc đặt allowMultiple: true.`
                });
            }
        }

        // Tạo bản sao lưu Snapshot tự động trước khi can thiệp code
        const snapshot = createSnapshot(fullPath);

        // Thay thế khối mã
        let newContent;
        if (allowMultiple) {
            newContent = normCurrent.split(normTarget).join(normalizeNewlines(replacementContent));
        } else {
            newContent = normCurrent.slice(0, index) + normalizeNewlines(replacementContent) + normCurrent.slice(index + normTarget.length);
        }

        if (currentContent.includes('\r\n')) {
            newContent = newContent.replace(/\n/g, '\r\n');
        }

        // Pre-flight Syntax Check
        const syntaxCheck = validateFileSyntax(fullPath, newContent);
        let syntaxWarning = null;
        if (!syntaxCheck.valid) {
            syntaxWarning = `⚠️ CẢNH BÁO LỖI CÚ PHÁP: ${syntaxCheck.error}`;
            console.warn(`[Pre-flight Syntax] ${fullPath} sau khi sửa có lỗi: ${syntaxCheck.error}`);
        }

        fs.writeFileSync(fullPath, newContent, 'utf8');

        res.json({
            success: true,
            message: `Đã chỉnh sửa thành công khối mã trong ${path.basename(fullPath)}!` + (syntaxWarning ? `\n${syntaxWarning}` : ''),
            filePath: fullPath,
            snapshotId: snapshot ? snapshot.snapshotId : null,
            syntaxValid: syntaxCheck.valid,
            syntaxError: syntaxCheck.valid ? null : syntaxCheck.error,
            syntaxWarning: syntaxWarning
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi chỉnh sửa file: ${err.message}` });
    }
});

// Hoàn tác mã nguồn về bản Snapshot (Rollback)
app.post('/api/rollback-code', (req, res) => {
    try {
        const { snapshotId, filePath } = req.body;
        if (!fs.existsSync(SNAPSHOTS_DIR)) {
            return res.json({ success: false, error: 'Chưa có bản snapshot nào được lưu.' });
        }

        let targetSnapshot = snapshotId;
        if (filePath && rejectPathTraversal(filePath, res)) return;
        if (!targetSnapshot || targetSnapshot === 'latest') {
            const files = fs.readdirSync(SNAPSHOTS_DIR);
            if (filePath) {
                const baseName = path.basename(filePath);
                const matching = files.filter(f => f.endsWith(`_${baseName}`)).sort();
                if (matching.length === 0) {
                    return res.json({ success: false, error: `Không tìm thấy snapshot nào cho file: ${baseName}` });
                }
                targetSnapshot = matching[matching.length - 1];
            } else {
                if (files.length === 0) return res.json({ success: false, error: 'Kho snapshot đang trống.' });
                targetSnapshot = files.sort()[files.length - 1];
            }
        }

        const snapshotNamePattern = SNAPSHOT_NAME_PATTERN;
        if (!snapshotNamePattern.test(targetSnapshot) || path.basename(targetSnapshot) !== targetSnapshot) {
            return res.json({ success: false, error: 'Snapshot ID không hợp lệ.' });
        }
        const snapshotPath = path.resolve(SNAPSHOTS_DIR, targetSnapshot);
        if (!assertSafePath(snapshotPath, res) || !fs.existsSync(snapshotPath)) {
            return res.json({ success: false, error: `Snapshot không tồn tại: ${targetSnapshot}` });
        }

        const originalBase = targetSnapshot.replace(/^\d+_/, '');
        const targetFullPath = filePath ? resolvePath(filePath) : resolvePath(originalBase);
        if (!assertSafePath(targetFullPath, res)) return; // Chặn path traversal

        fs.copyFileSync(snapshotPath, targetFullPath);

        res.json({
            success: true,
            message: `Đã hoàn tác khôi phục file ${path.basename(targetFullPath)} về bản snapshot [${targetSnapshot}] thành công!`,
            restoredFile: targetFullPath,
            snapshotId: targetSnapshot
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi khôi phục snapshot: ${err.message}` });
    }
});

// Lập bản đồ cấu trúc Codebase & Biểu tượng (AST & Symbol Tree)
app.post('/api/codebase-map', (req, res) => {
    try {
        const { rootDir, depth = 3 } = req.body;
        if (rootDir && rejectPathTraversal(rootDir, res)) return;
        const targetDir = rootDir ? resolvePath(rootDir) : BASE_DIR;
        if (!assertSafePath(targetDir, res)) return;

        if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
            return res.json({ success: false, error: `Thư mục không tồn tại: ${targetDir}` });
        }

        const ignoreList = new Set([
            'node_modules', '.git', '.snapshots', 'chrome_profile', 'dist', 'build', '.cache', 'temp', 'tmp'
        ]);

        function scanDir(dir, currentDepth) {
            if (currentDepth > depth) return null;
            let entries = [];
            try {
                const items = fs.readdirSync(dir, { withFileTypes: true });
                for (const it of items) {
                    if (ignoreList.has(it.name) || it.name.startsWith('.')) continue;
                    const full = path.join(dir, it.name);
                    if (it.isDirectory()) {
                        const children = scanDir(full, currentDepth + 1);
                        entries.push({
                            type: 'directory',
                            name: it.name,
                            path: path.relative(targetDir, full).replace(/\\/g, '/'),
                            children: children || []
                        });
                    } else {
                        const ext = path.extname(it.name).toLowerCase();
                        let symbols = [];
                        if (['.js', '.mjs', '.ts', '.py', '.json'].includes(ext)) {
                            try {
                                const code = fs.readFileSync(full, 'utf8').slice(0, 30000);
                                if (ext === '.json') {
                                    if (it.name === 'package.json') {
                                        const pkg = JSON.parse(code);
                                        symbols.push(`pkg: ${pkg.name || ''}`, `scripts: ${Object.keys(pkg.scripts || {}).join(', ')}`);
                                    }
                                } else if (ext === '.js' || ext === '.ts') {
                                    const fnMatches = code.match(/(?:function\s+([a-zA-Z0-9_$]+)|(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>|class\s+([a-zA-Z0-9_$]+)|app\.(get|post|put|delete)\(['"]([^'"]+)['"])/g) || [];
                                    symbols = fnMatches.slice(0, 10).map(s => s.trim().replace(/\s+/g, ' '));
                                } else if (ext === '.py') {
                                    const pyMatches = code.match(/(?:def\s+([a-zA-Z0-9_]+)|class\s+([a-zA-Z0-9_]+))/g) || [];
                                    symbols = pyMatches.slice(0, 10).map(s => s.trim());
                                }
                            } catch (e) {}
                        }
                        entries.push({
                            type: 'file',
                            name: it.name,
                            path: path.relative(targetDir, full).replace(/\\/g, '/'),
                            size: fs.statSync(full).size,
                            symbols: symbols.length > 0 ? symbols : undefined
                        });
                    }
                }
            } catch (e) {}
            return entries;
        }

        const tree = scanDir(targetDir, 1);
        res.json({
            success: true,
            rootDir: targetDir,
            tree: tree
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi quét sơ đồ codebase: ${err.message}` });
    }
});

// Đọc file
app.post('/api/read-file', (req, res) => {
    try {
        let { filePath, fileName } = req.body;
        const target = filePath || fileName;
        if (!target) return res.json({ success: false, error: 'Thiếu đường dẫn file (filePath)' });
        if (rejectPathTraversal(target, res)) return;

        const fullPath = resolvePath(target);
        if (!assertSafePath(fullPath, res)) return; // Chặn path traversal
        if (!fs.existsSync(fullPath)) {
            return res.json({ success: false, error: `File không tồn tại: ${fullPath}` });
        }

        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
            return res.json({ success: false, error: `Đường dẫn là thư mục, không phải file: ${fullPath}` });
        }

        const content = fs.readFileSync(fullPath, 'utf8');
        const lines = content.split('\n').length;

        res.json({
            success: true,
            fullPath: fullPath,
            content: content,
            lines: lines,
            size: stat.size
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi đọc file: ${err.message}` });
    }
});

// Tra cứu từ khóa trong file dữ liệu lớn / artifacts
app.post('/api/search-artifact', (req, res) => {
    try {
        let { file_path, filePath, keywords, query } = req.body;
        const targetFile = file_path || filePath;
        const searchKw = keywords || query || '';
        if (!targetFile) {
            return res.json({ success: false, error: 'Thiếu file_path' });
        }
        let resolved = targetFile;
        if (!path.isAbsolute(resolved)) {
            resolved = resolvePath(resolved);
        }
        if (!fs.existsSync(resolved)) {
            const alt = path.join(BASE_DIR, 'output', 'artifacts', path.basename(targetFile));
            if (fs.existsSync(alt)) resolved = alt;
            else return res.json({ success: false, error: `File không tồn tại: ${targetFile}` });
        }

        const content = fs.readFileSync(resolved, 'utf8');
        const kw = String(searchKw).trim();
        const searchResult = searchArtifactContent(content, kw, { maxSnippets: 12, contextRadius: 420 });
        if (!kw) {
            return res.json({
                success: true,
                filePath: resolved,
                totalLength: content.length,
                matchesCount: 0,
                totalMatches: 0,
                matchMode: 'preview',
                snippets: searchResult.snippets
            });
        }
        return res.json({
            success: true,
            filePath: resolved,
            totalLength: content.length,
            keywords: kw,
            matchesCount: searchResult.matchesCount,
            totalMatches: searchResult.totalMatches,
            matchMode: searchResult.matchMode,
            snippets: searchResult.snippets.length > 0
                ? searchResult.snippets
                : `Không tìm thấy từ khóa '${kw}' trong file. Tổng độ dài: ${content.length} ký tự. Hãy thử tách thành các từ khóa ngắn hoặc tìm số/tên riêng cụ thể.`
        });
    } catch (err) {
        return res.json({ success: false, error: err.message });
    }
});

// Phục vụ xem trước file trực tiếp trên Live Preview iframe / trình duyệt
app.get('/api/view-file', (req, res) => {
    try {
        const target = req.query.path || req.query.file;
        if (!target) return res.status(400).send('Thiếu đường dẫn file (path hoặc file)');
        if (rejectPathTraversal(target)) return res.status(400).send('🚫 Path bị từ chối: không cho phép thành phần .. trong đường dẫn.');
        const fullPath = resolvePath(target);
        if (!assertSafePath(fullPath, res)) return;
        if (!fs.existsSync(fullPath)) {
            return res.status(404).send(`<h3>Không tìm thấy file: ${target}</h3>`);
        }
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
            return res.status(400).send('Đường dẫn là thư mục, không phải file');
        }

        const ext = path.extname(fullPath).toLowerCase();

        // 1. Xem trước file CSV (Bảng tính Excel) dưới dạng Bảng tương tác thông minh
        if (ext === '.csv') {
            const raw = fs.readFileSync(fullPath, 'utf8');
            const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
            if (lines.length === 0) {
                return res.send(`<html><body style="background:#020617;color:#94a3b8;font-family:sans-serif;padding:20px;"><h3>File CSV trống</h3></body></html>`);
            }

            const parseRow = (line) => {
                const row = [];
                let inQuotes = false;
                let cur = '';
                for (let i = 0; i < line.length; i++) {
                    const c = line[i];
                    if (c === '"') {
                        inQuotes = !inQuotes;
                    } else if (c === ',' && !inQuotes) {
                        row.push(cur.trim());
                        cur = '';
                    } else {
                        cur += c;
                    }
                }
                row.push(cur.trim());
                return row;
            };

            const headers = parseRow(lines[0]);
            const rows = lines.slice(1).map(parseRow);

            const tableHtml = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>CSV Live Viewer</title>
    <style>
        body { margin: 0; background: #030712; color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 16px; }
        .toolbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 10px; }
        .title { font-weight: 800; color: #38bdf8; font-size: 0.95rem; }
        .search-box { background: #0f172a; border: 1px solid #334155; border-radius: 6px; padding: 6px 12px; color: #fff; font-size: 0.85rem; outline: none; width: 220px; }
        .search-box:focus { border-color: #38bdf8; }
        .badge { background: #1e293b; color: #10b981; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 700; }
        .table-wrap { overflow-x: auto; border: 1px solid #1e293b; border-radius: 8px; box-shadow: 0 4px 20px rgba(0,0,0,0.5); }
        table { width: 100%; border-collapse: collapse; text-align: left; font-size: 0.85rem; }
        th { background: #0f172a; color: #38bdf8; padding: 10px 14px; font-weight: 700; border-bottom: 2px solid #334155; white-space: nowrap; }
        td { padding: 9px 14px; border-bottom: 1px solid rgba(255,255,255,0.05); }
        tr:hover td { background: rgba(56, 189, 248, 0.05); }
        a { color: #60a5fa; text-decoration: none; word-break: break-all; }
        a:hover { text-decoration: underline; color: #93c5fd; }
    </style>
</head>
<body>
    <div class="toolbar">
        <div class="title">📊 BẢNG DỮ LIỆU EXCEL / CSV: <span class="badge">${rows.length} HÀNG</span></div>
        <input type="text" id="filterInput" class="search-box" placeholder="🔍 Lọc nhanh dữ liệu..." onkeyup="filterTable()">
    </div>
    <div class="table-wrap">
        <table id="dataTable">
            <thead>
                <tr>${headers.map(h => `<th>${escapeHtmlServer(h)}</th>`).join('')}</tr>
            </thead>
            <tbody>
                ${rows.map(r => `<tr>${r.map(cell => {
                    const isLink = cell.startsWith('http://') || cell.startsWith('https://');
                    const content = isLink ? `<a href="${cell}" target="_blank">${escapeHtmlServer(cell)} ↗</a>` : escapeHtmlServer(cell);
                    return `<td>${content}</td>`;
                }).join('')}</tr>`).join('')}
            </tbody>
        </table>
    </div>
    <script>
        function filterTable() {
            const filter = document.getElementById('filterInput').value.toLowerCase();
            const rows = document.querySelectorAll('#dataTable tbody tr');
            rows.forEach(r => {
                const txt = r.textContent.toLowerCase();
                r.style.display = txt.includes(filter) ? '' : 'none';
            });
        }
    </script>
</body>
</html>`;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(tableHtml);
        }

        // 2. Xem trước file Markdown (.md) dưới dạng Tài liệu Báo cáo cao cấp
        if (ext === '.md' || ext === '.markdown') {
            const raw = fs.readFileSync(fullPath, 'utf8');
            const mdHtml = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Markdown Report</title>
    <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
    <style>
        body { margin: 0; background: #030712; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; line-height: 1.7; }
        #content { max-width: 900px; margin: 0 auto; }
        h1, h2, h3 { color: #38bdf8; border-bottom: 1px solid rgba(255,255,255,0.08); padding-bottom: 6px; }
        code { background: #0f172a; color: #38bdf8; padding: 2px 6px; border-radius: 4px; font-family: monospace; }
        pre { background: #020617; border: 1px solid #1e293b; padding: 12px; border-radius: 8px; overflow-x: auto; }
        pre code { background: transparent; padding: 0; }
        table { border-collapse: collapse; width: 100%; margin: 16px 0; }
        th, td { border: 1px solid #1e293b; padding: 8px 12px; }
        th { background: #0f172a; color: #38bdf8; }
        blockquote { border-left: 3px solid #a855f7; margin: 12px 0; padding: 6px 14px; background: rgba(168,85,247,0.08); color: #c084fc; }
        a { color: #60a5fa; }
        hr { border: none; border-top: 1px solid #1e293b; margin: 24px 0; }
    </style>
</head>
<body>
    <div id="content"></div>
    <script>
        const rawMd = ${JSON.stringify(raw)};
        document.getElementById('content').innerHTML = marked.parse(rawMd);
    </script>
</body>
</html>`;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(mdHtml);
        }

        // 3. Xem trước file Text / JSON / Code
        if (ext === '.txt' || ext === '.json' || ext === '.js' || ext === '.py') {
            const raw = fs.readFileSync(fullPath, 'utf8');
            const codeHtml = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Text Viewer</title>
    <style>
        body { margin: 0; background: #030712; color: #a5f3fc; font-family: 'JetBrains Mono', Consolas, monospace; padding: 16px; font-size: 0.88rem; line-height: 1.5; }
        pre { margin: 0; white-space: pre-wrap; word-break: break-all; }
    </style>
</head>
<body>
    <pre>${escapeHtmlServer(raw)}</pre>
</body>
</html>`;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(codeHtml);
        }

        // 4. Xem trước hình ảnh (.png, .jpg, .jpeg, .webp, .gif) trong Studio Viewer đẹp mắt
        if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
            if (req.query.raw === '1') {
                return res.sendFile(fullPath);
            }
            const stat = fs.statSync(fullPath);
            const imageHtml = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Image Studio Viewer</title>
    <style>
        body { margin: 0; background: #030712; color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
        .toolbar { display: flex; justify-content: space-between; align-items: center; padding: 10px 18px; background: #0b1329; border-bottom: 1px solid #1e293b; }
        .info { font-weight: 700; color: #38bdf8; font-size: 0.88rem; display: flex; align-items: center; gap: 8px; }
        .badge { background: #1e293b; color: #10b981; padding: 3px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 700; }
        .btn-dl { background: linear-gradient(135deg, #0284c7, #2563eb); color: #fff; padding: 6px 14px; border-radius: 6px; text-decoration: none; font-size: 0.82rem; font-weight: 600; border: none; cursor: pointer; transition: all 0.2s; }
        .btn-dl:hover { background: linear-gradient(135deg, #0369a1, #1d4ed8); transform: translateY(-1px); }
        .canvas-area { flex: 1; display: flex; justify-content: center; align-items: center; padding: 20px; overflow: auto; background-image: radial-gradient(rgba(255,255,255,0.06) 1px, transparent 1px); background-size: 16px 16px; }
        .canvas-area img { max-width: 95%; max-height: 85vh; object-fit: contain; border-radius: 8px; box-shadow: 0 10px 40px rgba(0,0,0,0.85); border: 1px solid rgba(255,255,255,0.1); }
    </style>
</head>
<body>
    <div class="toolbar">
        <div class="info">
            <span>🖼️ AI ARTWORK / IMAGE: <b>${escapeHtmlServer(path.basename(fullPath))}</b></span>
            <span class="badge">${(stat.size / 1024).toFixed(1)} KB</span>
        </div>
        <div>
            <a href="/api/view-file?path=${encodeURIComponent(target)}&raw=1" download="${path.basename(fullPath)}" class="btn-dl">📥 Tải Ảnh Về Máy</a>
        </div>
    </div>
    <div class="canvas-area">
        <img src="/api/view-file?path=${encodeURIComponent(target)}&raw=1" alt="${escapeHtmlServer(path.basename(fullPath))}">
    </div>
</body>
</html>`;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(imageHtml);
        }

        // 5. Xem trước file PDF trong iframe
        if (ext === '.pdf') {
            res.setHeader('Content-Type', 'application/pdf');
            return res.sendFile(fullPath);
        }

        // Mặc định cho HTML, SVG
        res.sendFile(fullPath);
    } catch (err) {
        res.status(500).send(`Lỗi máy chủ xem trước: ${err.message}`);
    }
});

app.post('/api/list-files', (req, res) => {
    try {
        let { dirPath, recursive } = req.body;
        if (dirPath && rejectPathTraversal(dirPath, res)) return;
        const targetDir = resolvePath(dirPath || '.');
        if (!assertSafePath(targetDir, res)) return;
        if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
            return res.json({ success: false, error: `Thư mục không tồn tại: ${targetDir}` });
        }

        function scanDir(dir, depth = 0) {
            if (depth > (recursive ? 3 : 1)) return [];
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            let list = [];
            for (const entry of entries) {
                if (entry.name === 'node_modules' || entry.name === '.git') continue;
                const fullItemPath = path.join(dir, entry.name);
                const relPath = path.relative(targetDir, fullItemPath);
                if (entry.isDirectory()) {
                    list.push({ name: entry.name, path: relPath, type: 'directory' });
                    if (recursive) {
                        list = list.concat(scanDir(fullItemPath, depth + 1));
                    }
                } else {
                    const stat = fs.statSync(fullItemPath);
                    list.push({ name: entry.name, path: relPath, type: 'file', size: stat.size });
                }
            }
            return list;
        }

        const items = scanDir(targetDir);
        res.json({
            success: true,
            targetDir: targetDir,
            totalItems: items.length,
            items: items
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi quét thư mục: ${err.message}` });
    }
});

// API trả về thông tin Workspace xuất sản phẩm
app.get('/api/workspace-info', (req, res) => {
    const todayDir = getTodayOutputDir();
    res.json({
        success: true,
        outputBaseDir: GEMINI_OUTPUT_DIR,
        todayDir: todayDir,
        todayFolder: path.basename(todayDir),
        memoryDir: MEMORY_DIR,
        researchDir: RESEARCH_DIR
    });
});


// Snapshots Manager — Liệt kê tất cả snapshots hiện có
app.get('/api/snapshots', (req, res) => {
    try {
        if (!fs.existsSync(SNAPSHOTS_DIR)) return res.json({ success: true, snapshots: [], total: 0 });
        const files = fs.readdirSync(SNAPSHOTS_DIR)
            .filter(f => SNAPSHOT_NAME_PATTERN.test(f))
            .filter(f => {
                try {
                    return fs.lstatSync(path.join(SNAPSHOTS_DIR, f)).isFile();
                } catch (e) {
                    return false;
                }
            })
            .sort().reverse();
        const snapshots = files.slice(0, 50).map(f => {
            const stat = fs.statSync(path.join(SNAPSHOTS_DIR, f));
            const parts = f.match(/^(\d+)_(.+)$/);
            return {
                snapshotId: f,
                originalFile: parts ? parts[2] : f,
                timestamp: parts ? new Date(parseInt(parts[1])).toLocaleString('vi-VN') : 'Unknown',
                sizeFormatted: `${Math.round(stat.size / 1024 * 10) / 10} KB`
            };
        });
        res.json({ success: true, snapshots, total: files.length });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

// File Diff — So sánh nội dung 2 files (unified diff)
app.post('/api/diff-files', (req, res) => {
    try {
        const { filePathA, filePathB } = req.body;
        if (!filePathA || !filePathB) return res.json({ success: false, error: 'Cần cung cấp filePathA và filePathB' });

        const fullA = resolvePath(filePathA);
        const fullB = resolvePath(filePathB);
        if (!assertSafePath(fullA, res) || !assertSafePath(fullB, res)) return;
        if (!fs.existsSync(fullA)) return res.json({ success: false, error: `File A không tồn tại: ${filePathA}` });
        if (!fs.existsSync(fullB)) return res.json({ success: false, error: `File B không tồn tại: ${filePathB}` });

        const linesA = fs.readFileSync(fullA, 'utf8').split('\n');
        const linesB = fs.readFileSync(fullB, 'utf8').split('\n');

        // LCS-based diff
        const diff = [];
        let i = 0, j = 0;
        while (i < linesA.length || j < linesB.length) {
            if (i < linesA.length && j < linesB.length && linesA[i] === linesB[j]) {
                diff.push({ type: 'same', line: linesA[i] }); i++; j++;
            } else if (j < linesB.length && (i >= linesA.length || linesA[i] !== linesB[j])) {
                diff.push({ type: 'added', line: linesB[j], lineB: j + 1 }); j++;
            } else {
                diff.push({ type: 'removed', line: linesA[i], lineA: i + 1 }); i++;
            }
        }

        const added = diff.filter(d => d.type === 'added').length;
        const removed = diff.filter(d => d.type === 'removed').length;
        const diffText = diff.filter(d => d.type !== 'same')
            .map(d => d.type === 'added' ? `+[L${d.lineB}] ${d.line}` : `-[L${d.lineA}] ${d.line}`)
            .join('\n');

        res.json({
            success: true,
            fileA: path.basename(fullA), fileB: path.basename(fullB),
            summary: { added, removed, identical: added === 0 && removed === 0 },
            diffText: diffText.slice(0, 8000) + (diffText.length > 8000 ? '\n...[truncated]' : '')
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi diff files: ${err.message}` });
    }
});

// Xóa file an toàn trong workspace (tự động tạo snapshot trước khi xóa)
app.post('/api/delete-file', (req, res) => {
    try {
        const { filePath } = req.body;
        if (!filePath) return res.json({ success: false, error: 'Thiếu đường dẫn file (filePath)' });
        if (rejectPathTraversal(filePath, res)) return;
        const fullPath = resolvePath(filePath);
        if (!assertSafePath(fullPath, res)) return;
        if (!fs.existsSync(fullPath)) {
            return res.json({ success: false, error: `File không tồn tại: ${filePath}` });
        }
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
            return res.json({ success: false, error: 'Không hỗ trợ xóa nguyên thư mục qua /api/delete-file' });
        }
        const snapshot = createSnapshot(fullPath);
        fs.unlinkSync(fullPath);
        res.json({
            success: true,
            message: `Đã xóa file ${path.basename(fullPath)} (có thể khôi phục từ snapshot).`,
            deletedPath: fullPath,
            snapshotId: snapshot ? snapshot.snapshotId : null
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi xóa file: ${err.message}` });
    }
});

// Dọn dẹp file tạm cũ an toàn (chỉ quét trong output/sandbox_workspace và output/artifacts)
app.post('/api/clean-outputs', (req, res) => {
    try {
        const maxAgeHours = Math.max(parseFloat(req.body?.maxAgeHours ?? 24) || 24, 0);
        const cutoffMs = Date.now() - maxAgeHours * 3600 * 1000;
        const targetDirs = [
            path.join(BASE_DIR, 'output', 'sandbox_workspace'),
            path.join(BASE_DIR, 'output', 'sandbox_scripts'),
            path.join(BASE_DIR, 'output', 'artifacts')
        ];
        let deletedCount = 0;
        let freedBytes = 0;
        for (const dir of targetDirs) {
            if (!fs.existsSync(dir)) continue;
            for (const entry of fs.readdirSync(dir)) {
                const full = path.join(dir, entry);
                try {
                    const st = fs.statSync(full);
                    if (st.isFile() && st.mtimeMs <= cutoffMs) {
                        freedBytes += st.size;
                        fs.unlinkSync(full);
                        deletedCount++;
                    }
                } catch (e) {}
            }
        }
        res.json({
            success: true,
            deletedCount,
            freedMB: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
            message: `Đã dọn ${deletedCount} file tạm cũ (> ${maxAgeHours}h), giải phóng ${(freedBytes / (1024 * 1024)).toFixed(2)} MB.`
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi dọn output: ${err.message}` });
    }
});
}

module.exports = { registerFileRoutes, searchArtifactContent };
