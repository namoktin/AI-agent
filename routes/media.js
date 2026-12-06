/**
 * routes/media.js
 * Non-blocking Multimodal Media, Document, Spreadsheet & Hybrid Vision Routes
 */

const fs = require('fs');
const path = require('path');
const { callGeminiHybrid } = require('../services/llm_client');

function registerMediaRoutes(app, ctx) {
    const { BASE_DIR, resolvePath, execFileAsync, getOrchestrator } = ctx;

    // 1. Inspect media (audio, video, image) - non-blocking execFileAsync
    app.post('/api/inspect-media', async (req, res) => {
        try {
            const { filePath, focus_query, query } = req.body;
            if (!filePath) return res.json({ success: false, error: 'Thiếu filePath' });
            const targetPath = resolvePath(filePath);
            if (!fs.existsSync(targetPath)) {
                return res.json({ success: false, error: 'File không tồn tại trên đĩa' });
            }

            const enginePath = path.resolve(BASE_DIR, 'utils', 'universal_media_engine.py');
            const tempDir = path.resolve(BASE_DIR, 'output', 'sandbox_scripts');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            const tmpJson = path.join(tempDir, `inspect_${Date.now()}_${Math.random().toString(36).substr(2, 6)}.json`);
            const cleanQuery = (focus_query || query || '').replace(/[\r\n\t"'\\]+/g, ' ').slice(0, 300).trim();

            try {
                await execFileAsync('python', [
                    enginePath,
                    '--action', 'inspect_media',
                    '--file', targetPath,
                    '--query', cleanQuery,
                    '--out-json', tmpJson
                ], { timeout: 90000, maxBuffer: 10 * 1024 * 1024 });
                if (fs.existsSync(tmpJson)) {
                    const rawJson = fs.readFileSync(tmpJson, 'utf8');
                    try { fs.unlinkSync(tmpJson); } catch (e) {}
                    const mediaRes = JSON.parse(rawJson);
                    if (mediaRes && mediaRes.status === 'ok') {
                        return res.json({ success: true, ...mediaRes });
                    }
                }
            } catch (engineErr) {
                console.error(`[InspectMedia] Universal Engine fallback: ${engineErr.message}`);
            }

            const stat = fs.statSync(targetPath);
            const ext = path.extname(targetPath).toLowerCase();
            let mediaInfo = {
                success: true,
                filePath: targetPath,
                sizeBytes: stat.size,
                sizeKb: Math.round(stat.size / 1024),
                extension: ext,
                duration: 0,
                hasAudio: false,
                hasVideo: false,
                streams: []
            };

            if (['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.mp4', '.mkv', '.mov', '.webm', '.avi'].includes(ext)) {
                try {
                    await execFileAsync('ffmpeg', ['-i', targetPath, '-hide_banner'], { timeout: 10000, maxBuffer: 5 * 1024 * 1024 });
                } catch (err) {
                    const output = (err.stderr ? err.stderr.toString() : '') + (err.stdout ? err.stdout.toString() : '');
                    const durMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
                    if (durMatch) {
                        mediaInfo.duration = Math.round((parseFloat(durMatch[1]) * 3600 + parseFloat(durMatch[2]) * 60 + parseFloat(durMatch[3])) * 100) / 100;
                    }
                    for (const line of output.split('\n')) {
                        if (line.includes('Stream #') && line.includes('Audio:')) {
                            mediaInfo.hasAudio = true;
                            mediaInfo.streams.push(line.trim());
                        }
                        if (line.includes('Stream #') && line.includes('Video:')) {
                            mediaInfo.hasVideo = true;
                            mediaInfo.streams.push(line.trim());
                        }
                    }
                }
            }

            if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
                try {
                    const fd = fs.openSync(targetPath, 'r');
                    const buf = Buffer.alloc(24);
                    fs.readSync(fd, buf, 0, 24, 0);
                    fs.closeSync(fd);
                    mediaInfo.isImage = true;
                    if (ext === '.png' && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
                        mediaInfo.magicValid = true;
                        mediaInfo.width = buf.readUInt32BE(16);
                        mediaInfo.height = buf.readUInt32BE(20);
                    } else if (['.jpg', '.jpeg'].includes(ext) && buf[0] === 0xFF && buf[1] === 0xD8) {
                        mediaInfo.magicValid = true;
                    } else if (ext === '.webp' && buf.toString('ascii', 0, 4) === 'RIFF') {
                        mediaInfo.magicValid = true;
                    }
                } catch (imgErr) {}
            }

            res.json(mediaInfo);
        } catch (err) {
            res.json({ success: false, error: err.message });
        }
    });

    // 2. Inspect Spreadsheet (.xlsx, .xls, .csv) with exact CLI args & theme color support
    app.post('/api/inspect-spreadsheet', async (req, res) => {
        try {
            const { filePath, sheetName, action = 'summary', targetCell, column, searchTerm } = req.body;
            if (!filePath) return res.json({ success: false, error: 'Thiếu filePath' });
            const targetPath = resolvePath(filePath);
            if (!fs.existsSync(targetPath)) {
                return res.json({ success: false, error: 'File không tồn tại trên đĩa' });
            }
            const scriptPath = path.join(BASE_DIR, 'utils', 'universal_spreadsheet_engine.py');
            const args = [scriptPath, '--file', targetPath, '--action', action];
            if (sheetName) args.push('--sheet', sheetName);
            if (targetCell) args.push('--cell', targetCell);
            if (column) args.push('--column', column);
            if (searchTerm) args.push('--search', searchTerm);
            const { stdout } = await execFileAsync('python', args, { encoding: 'utf-8', timeout: 60000, maxBuffer: 10 * 1024 * 1024 });
            res.json(JSON.parse(stdout));
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    // 3. Inspect Document (.pdf, .docx, .pptx, .txt)
    app.post('/api/inspect-document', async (req, res) => {
        try {
            const { filePath, action = 'summary', keyword, page } = req.body;
            if (!filePath) return res.json({ success: false, error: 'Thiếu filePath' });
            const targetPath = resolvePath(filePath);
            if (!fs.existsSync(targetPath)) {
                return res.json({ success: false, error: 'File không tồn tại trên đĩa' });
            }
            const scriptPath = path.join(BASE_DIR, 'utils', 'universal_document_engine.py');
            const args = [scriptPath, '--file', targetPath, '--action', action];
            if (keyword) args.push('--keyword', keyword);
            if (page) args.push('--page', String(page));
            const { stdout } = await execFileAsync('python', args, { encoding: 'utf-8', timeout: 60000, maxBuffer: 10 * 1024 * 1024 });
            res.json(JSON.parse(stdout));
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    // 4. Audio/Video Transcript (YouTube / Local Whisper)
    app.post('/api/get-media-transcript', async (req, res) => {
        try {
            const { url, filePath, query } = req.body;
            if (!url && !filePath) return res.json({ success: false, error: 'Thiếu url hoặc filePath' });
            const scriptPath = path.join(BASE_DIR, 'utils', 'universal_media_engine.py');
            const target = url || resolvePath(filePath);
            const action = url ? 'youtube_transcript' : 'transcribe_audio';
            const args = [scriptPath, '--action', action];
            if (url) args.push('--url', target);
            else args.push('--file', target);
            if (query) args.push('--query', String(query));
            const { stdout } = await execFileAsync('python', args, { encoding: 'utf-8', timeout: 90000, maxBuffer: 10 * 1024 * 1024 });
            res.json(JSON.parse(stdout));
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    // 5. Video Frame Contact Sheet Extractor (v8.4: fixed action='inspect_video' & YouTube URL support)
    app.post('/api/extract-video-frames', async (req, res) => {
        try {
            const { url, filePath, timestamps, query } = req.body;
            if (!url && !filePath) return res.json({ success: false, error: 'Thiếu url hoặc filePath' });
            const scriptPath = path.join(BASE_DIR, 'utils', 'universal_media_engine.py');
            const args = [scriptPath, '--action', 'inspect_video'];
            if (url) args.push('--url', String(url));
            else args.push('--file', resolvePath(filePath));
            if (timestamps) args.push('--timestamps', Array.isArray(timestamps) ? timestamps.join(',') : String(timestamps));
            if (query) args.push('--query', String(query));
            const { stdout } = await execFileAsync('python', args, { encoding: 'utf-8', timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
            res.json(JSON.parse(stdout));
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    // 6. Hybrid Vision Image Analyzer (SMART_MODEL gemini-3-flash-preview HIGH -> FAST_MODEL gemini-3.1-flash-lite HIGH)
    // Supports BOTH local disk filePath AND remote https:// image URLs (with automatic Met Museum /web-large/ size fallback).
    app.post('/api/analyze-image', async (req, res) => {
        try {
            const { filePath, url, imageUrl, prompt = 'Describe this image in detail, transcribing all text, formulas, fractions, tables, and notable objects.' } = req.body;
            const rawSrc = String(url || imageUrl || filePath || '').trim();
            if (!rawSrc) return res.json({ success: false, error: 'Thiếu filePath hoặc url' });

            const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
            let targetPath = rawSrc;
            let mimeType = 'image/jpeg';
            let b64 = '';

            if (/^https?:\/\//i.test(rawSrc)) {
                if (ctx.isUrlSafe && !ctx.isUrlSafe(rawSrc)) {
                    return res.json({ success: false, error: 'URL ảnh không hợp lệ hoặc trỏ tới mạng nội bộ' });
                }
                const fetchImageBytes = async (imgUrl) => {
                    const resp = await fetch(imgUrl, {
                        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36', 'Accept': 'image/*,*/*;q=0.8' },
                        signal: AbortSignal.timeout(20000)
                    });
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    const ct = (resp.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
                    const buf = Buffer.from(await resp.arrayBuffer());
                    return { buf, ct };
                };

                let fetched = null;
                try {
                    fetched = await fetchImageBytes(rawSrc);
                    if (fetched.buf.length > 10 * 1024 * 1024 && /images\.metmuseum\.org\/.*\/original\//i.test(rawSrc)) {
                        const smallerUrl = rawSrc.replace('/original/', '/web-large/');
                        try { fetched = await fetchImageBytes(smallerUrl); targetPath = smallerUrl; } catch (e) {}
                    }
                } catch (e) {
                    if (/images\.metmuseum\.org\/.*\/original\//i.test(rawSrc)) {
                        const smallerUrl = rawSrc.replace('/original/', '/web-large/');
                        fetched = await fetchImageBytes(smallerUrl);
                        targetPath = smallerUrl;
                    } else {
                        throw e;
                    }
                }
                const extFromUrl = path.extname(new URL(targetPath).pathname).toLowerCase();
                mimeType = (fetched.ct && fetched.ct.startsWith('image/')) ? fetched.ct : (mimeMap[extFromUrl] || 'image/jpeg');
                b64 = fetched.buf.toString('base64');
            } else {
                targetPath = resolvePath(rawSrc);
                if (!fs.existsSync(targetPath)) {
                    return res.json({ success: false, error: 'File không tồn tại trên đĩa' });
                }
                const ext = path.extname(targetPath).toLowerCase();
                mimeType = mimeMap[ext] || 'image/png';
                b64 = fs.readFileSync(targetPath).toString('base64');
            }

            const { globalOrchestrator } = getOrchestrator();
            const outcome = await callGeminiHybrid({
                orchestrator: globalOrchestrator,
                tag: 'AnalyzeImage',
                smartTimeoutMs: 12000,
                fastTimeoutMs: 18000,
                maxDurationMs: 55000,
                preferredModel: String(req.body?.__preferredModel || ''),
                strictPinned: Boolean(req.body?.__strictPinnedModel),
                thinkingLevel: 'HIGH',
                requestBody: {
                    contents: [{
                        role: 'user',
                        parts: [
                            { inlineData: { mimeType, data: b64 } },
                            { text: prompt }
                        ]
                    }],
                    generationConfig: { temperature: 0.1, maxOutputTokens: 8192 }
                }
            });

            if (!outcome.ok) {
                return res.json({ success: false, error: `Vision API error: ${outcome.error}` });
            }

            res.json({
                success: true,
                filePath: targetPath,
                model: outcome.model,
                analysis: outcome.text,
                result: outcome.text
            });
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    // 7. Extract Audio track from video (non-blocking ffmpeg via execFileAsync)
    app.post('/api/extract-audio', async (req, res) => {
        try {
            const { videoPath, filePath, outputPath, format = 'mp3' } = req.body;
            const srcInput = videoPath || filePath;
            if (!srcInput) return res.json({ success: false, error: 'Thiếu videoPath' });
            const srcPath = resolvePath(srcInput);
            if (ctx.assertSafePath && !ctx.assertSafePath(srcPath, res)) return;
            if (!fs.existsSync(srcPath)) return res.json({ success: false, error: 'File video không tồn tại' });

            const safeExt = /^(?:mp3|wav|m4a|aac|ogg)$/i.test(format) ? format.toLowerCase() : 'mp3';
            const outDir = path.join(BASE_DIR, 'output', 'sandbox_workspace');
            if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
            const dstPath = outputPath ? resolvePath(outputPath, true) : path.join(outDir, `${path.parse(srcPath).name}_audio.${safeExt}`);
            if (ctx.assertSafePath && !ctx.assertSafePath(dstPath, res)) return;

            const ffmpegArgs = safeExt === 'wav'
                ? ['-y', '-i', srcPath, '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', dstPath]
                : ['-y', '-i', srcPath, '-vn', '-q:a', '2', dstPath];

            await execFileAsync('ffmpeg', ffmpegArgs, { timeout: 120000, maxBuffer: 5 * 1024 * 1024 });
            const stat = fs.existsSync(dstPath) ? fs.statSync(dstPath) : null;
            if (!stat || stat.size < 100) {
                return res.json({ success: false, error: 'Trích xuất âm thanh thất bại (file rỗng)' });
            }
            res.json({ success: true, outputPath: dstPath, sizeBytes: stat.size, format: safeExt });
        } catch (e) {
            res.json({ success: false, error: `Lỗi extract-audio: ${e.message}` });
        }
    });

    // 8. Merge Audio + Video with optional Audio Ducking (non-blocking ffmpeg via execFileAsync)
    app.post('/api/merge-audio-video', async (req, res) => {
        try {
            const { videoPath, audioPath, outputPath, ducking = true } = req.body;
            if (!videoPath || !audioPath) return res.json({ success: false, error: 'Thiếu videoPath hoặc audioPath' });
            const vPath = resolvePath(videoPath);
            const aPath = resolvePath(audioPath);
            if (ctx.assertSafePath && (!ctx.assertSafePath(vPath, res) || !ctx.assertSafePath(aPath, res))) return;
            if (!fs.existsSync(vPath) || !fs.existsSync(aPath)) {
                return res.json({ success: false, error: 'File video hoặc audio không tồn tại' });
            }
            const outDir = path.join(BASE_DIR, 'output', 'sandbox_workspace');
            if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
            const dstPath = outputPath ? resolvePath(outputPath, true) : path.join(outDir, `${path.parse(vPath).name}_merged.mp4`);
            if (ctx.assertSafePath && !ctx.assertSafePath(dstPath, res)) return;

            const ffmpegArgs = ducking
                ? ['-y', '-i', vPath, '-i', aPath, '-filter_complex', '[0:a]volume=0.20[bg];[1:a]volume=1.6[voice];[bg][voice]amix=inputs=2:duration=first:dropout_transition=2[aout]', '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', dstPath]
                : ['-y', '-i', vPath, '-i', aPath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-shortest', dstPath];

            await execFileAsync('ffmpeg', ffmpegArgs, { timeout: 180000, maxBuffer: 5 * 1024 * 1024 });
            const stat = fs.existsSync(dstPath) ? fs.statSync(dstPath) : null;
            if (!stat || stat.size < 1000) {
                return res.json({ success: false, error: 'Ghép video thất bại (file rỗng)' });
            }
            res.json({ success: true, outputPath: dstPath, sizeBytes: stat.size });
        } catch (e) {
            res.json({ success: false, error: `Lỗi merge-audio-video: ${e.message}` });
        }
    });
}

module.exports = { registerMediaRoutes };
