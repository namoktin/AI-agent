/**
 * core/orchestrator/MediaIngestion.js
 * Universal Attachment & Multimodal Media Ingestion (Non-blocking execFileAsync)
 * Handles ZIP, Excel/CSV, structured text/code, and Audio/Image/Video with shared Whisper cache.
 */

const fs = require('fs');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');
const execFileAsync = util.promisify(execFile);

const ROOT_DIR = path.resolve(__dirname, '..', '..');

/**
 * Stage an external attachment into output/sandbox_workspace/<basename> so RUN_CODE,
 * READ_FILE, and media tools resolve filenames with zero path impedance.
 */
function stageFileIntoSandbox(attPath, rootDir = ROOT_DIR) {
    if (!attPath || typeof attPath !== 'string' || !fs.existsSync(attPath)) return null;
    try {
        const srcStat = fs.statSync(attPath);
        if (!srcStat.isFile()) return null;
        const sandboxDir = path.join(rootDir, 'output', 'sandbox_workspace');
        if (!fs.existsSync(sandboxDir)) fs.mkdirSync(sandboxDir, { recursive: true });
        const dstPath = path.join(sandboxDir, path.basename(attPath));
        if (path.resolve(attPath).toLowerCase() === path.resolve(dstPath).toLowerCase()) {
            return dstPath;
        }
        let needsCopy = true;
        if (fs.existsSync(dstPath)) {
            const dstStat = fs.statSync(dstPath);
            if (dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) {
                needsCopy = false;
            }
        }
        if (needsCopy) {
            fs.copyFileSync(attPath, dstPath);
        }
        return dstPath;
    } catch (e) {
        return null;
    }
}

/**
 * Shared promise-deduplicated Whisper transcription with negative caching
 * so a single audio file NEVER triggers duplicate Whisper processes.
 */
async function transcribeAudioCached(orchestrator, attPath) {
    orchestrator._audioTranscriptCache = orchestrator._audioTranscriptCache || new Map();
    orchestrator._audioTranscriptPending = orchestrator._audioTranscriptPending || new Map();

    if (orchestrator._audioTranscriptCache.has(attPath)) {
        return orchestrator._audioTranscriptCache.get(attPath);
    }

    if (!orchestrator._audioTranscriptPending.has(attPath)) {
        const engPath = path.join(ROOT_DIR, 'utils', 'universal_media_engine.py');
        const p = execFileAsync('python', [
            engPath,
            '--action', 'transcribe_audio',
            '--file', attPath
        ], { encoding: 'utf-8', timeout: 90000, maxBuffer: 10 * 1024 * 1024 })
            .then(({ stdout: out }) => {
                const parsed = JSON.parse((out || '').trim());
                const tr = (parsed && parsed.data && parsed.data.transcript) ? parsed.data.transcript : '';
                orchestrator._audioTranscriptCache.set(attPath, tr);
                return tr;
            })
            .catch((wErr) => {
                orchestrator.log(`⚠️ [WhisperIngestion] Whisper note: ${wErr.message}`);
                orchestrator._audioTranscriptCache.set(attPath, '');
                return '';
            })
            .finally(() => {
                orchestrator._audioTranscriptPending.delete(attPath);
            });
        orchestrator._audioTranscriptPending.set(attPath, p);
    }

    return orchestrator._audioTranscriptPending.get(attPath);
}

/**
 * Universal Pre-Ingestion for attached files (ZIP, Excel/CSV, Text/Code, Media).
 * 100% async (zero execSync blocking).
 */
async function ingestAttachmentUniversal(orchestrator, attPath, taskId, userTaskQuery = '') {
    if (!attPath || !fs.existsSync(attPath)) return null;
    const ext = path.extname(attPath).toLowerCase();
    const baseName = path.basename(attPath);
    const stat = fs.statSync(attPath);
    if (stat.size === 0) return null;

    // Stage every attached file directly into output/sandbox_workspace/<basename> (Zero Sandbox Impedance)
    stageFileIntoSandbox(attPath, ROOT_DIR);

    // 1. GIẢI NÉN TỆP NÉN (.zip)
    if (ext === '.zip') {
        try {
            const extractDir = path.join(ROOT_DIR, 'output', `extracted_${(taskId || Date.now()).toString().replace(/[^a-zA-Z0-9_-]/g, '')}`);
            if (!fs.existsSync(extractDir)) fs.mkdirSync(extractDir, { recursive: true });
            const tempDir = path.join(ROOT_DIR, 'output', 'sandbox_scripts');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            const scriptFile = path.join(tempDir, `unzip_${Date.now()}_${Math.random().toString(36).substr(2, 6)}.py`);
            const pyCode = [
                'import zipfile, sys',
                `with zipfile.ZipFile(${JSON.stringify(attPath)}, 'r') as z:`,
                `    z.extractall(${JSON.stringify(extractDir)})`
            ].join('\n');
            fs.writeFileSync(scriptFile, pyCode, 'utf8');
            try {
                await execFileAsync('python', [scriptFile], { timeout: 30000, maxBuffer: 10 * 1024 * 1024 });
            } finally {
                try { if (fs.existsSync(scriptFile)) fs.unlinkSync(scriptFile); } catch (e) {}
            }

            const files = [];
            const walk = (dir) => {
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) walk(full);
                    else files.push(full);
                }
            };
            walk(extractDir);

            let out = `[UNIVERSAL ZIP INGESTION - TỆP NÉN ${baseName} ĐÃ GIẢI NÉN VÀO: ${extractDir}]\nDanh sách tệp con (${files.length} tệp):\n`;
            for (const f of files.slice(0, 25)) {
                stageFileIntoSandbox(f, ROOT_DIR);
                const fExt = path.extname(f).toLowerCase();
                const fSize = fs.statSync(f).size;
                out += `- ${f} (${fSize} bytes)\n`;
                if (['.txt', '.json', '.jsonld', '.xml', '.csv', '.md', '.py', '.html', '.yaml', '.yml'].includes(fExt) && fSize <= 50000) {
                    try {
                        const content = fs.readFileSync(f, 'utf8');
                        out += `  [NỘI DUNG ${path.basename(f)}]:\n\`\`\`\n${content.slice(0, 12000)}\n\`\`\`\n`;
                    } catch (e) {}
                }
            }
            const excelFiles = files.filter(f => /\.(xlsx|xls)$/i.test(f));
            for (const ef of excelFiles.slice(0, 3)) {
                try {
                    const pyXlsx = [
                        'import pandas as pd',
                        `xl = pd.ExcelFile(${JSON.stringify(ef)})`,
                        'print("Sheets:", xl.sheet_names)',
                        'df = pd.read_excel(xl, sheet_name=0)',
                        'print(df.head(10).to_string())'
                    ].join('\n');
                    const { stdout: xlsxSummary } = await execFileAsync('python', ['-c', pyXlsx], { encoding: 'utf8', timeout: 15000, maxBuffer: 5 * 1024 * 1024 });
                    out += `  [TÓM TẮT EXCEL ${path.basename(ef)}]:\n${xlsxSummary.slice(0, 4000)}\n`;
                } catch (e) {}
            }
            return out;
        } catch (err) {
            orchestrator.log(`⚠️ Lỗi giải nén ZIP [${baseName}]: ${err.message}`);
            return null;
        }
    }

    // 2. BẢNG TÍNH (.xlsx, .xls, .csv)
    if (['.xlsx', '.xls', '.csv'].includes(ext)) {
        try {
            const tempDir = path.join(ROOT_DIR, 'output', 'sandbox_scripts');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            const scriptFile = path.join(tempDir, `ingest_${Date.now()}_${Math.random().toString(36).substr(2, 6)}.py`);
            const pyCode = [
                'import pandas as pd, sys',
                'sys.stdout.reconfigure(encoding="utf-8", errors="replace")',
                'pd.set_option("display.max_columns", None)',
                'pd.set_option("display.width", 1000)',
                'pd.set_option("display.max_colwidth", 140)',
                `p = ${JSON.stringify(attPath)}`,
                'def dump_df(df):',
                '    total_rows = len(df)',
                '    if total_rows <= 300:',
                '        view = df',
                '        print(f"[COMPLETE TABLE: ALL {total_rows} OF {total_rows} ROWS SHOWN BELOW — NOT TRUNCATED]")',
                '    else:',
                '        view = pd.concat([df.head(80), df.tail(40)])',
                '        print(f"[PREVIEW: showing first 80 + last 40 of {total_rows} rows — use RUN_CODE to process full sheet]")',
                '    try: print(view.to_markdown(index=False))',
                '    except Exception: print(view.to_string())',
                'if p.lower().endswith((".xlsx", ".xls")):',
                '    xl = pd.ExcelFile(p)',
                '    print("Danh sách sheet_names:", xl.sheet_names)',
                '    for s in xl.sheet_names[:15]:',
                '        df = pd.read_excel(p, sheet_name=s)',
                '        print(f"=== Sheet: {s} ({df.shape[0]} hàng x {df.shape[1]} cột) ===")',
                '        print("Cột:", list(df.columns))',
                '        dump_df(df)',
                '    if p.lower().endswith(".xlsx"):',
                '        try:',
                `            sys.path.insert(0, ${JSON.stringify(ROOT_DIR)})`,
                '            import openpyxl',
                '            from utils.excel_color_helper import get_cell_color_hex',
                '            wb = openpyxl.load_workbook(p, data_only=True)',
                '            for s in wb.sheetnames[:5]:',
                '                ws = wb[s]',
                '                ccounts = {}',
                '                labeled = []',
                '                for r in range(1, min(ws.max_row + 1, 100)):',
                '                    for c in range(1, min(ws.max_column + 1, 60)):',
                '                        cl = ws.cell(row=r, column=c)',
                '                        hx = get_cell_color_hex(cl, wb) if (cl.fill and cl.fill.fill_type not in (None, "none")) else None',
                '                        if hx and hx.upper() not in ("FFFFFF", "00000000", "FFFFFFFF"):',
                '                            ccounts[hx.upper()] = ccounts.get(hx.upper(), 0) + 1',
                '                        if cl.value is not None and str(cl.value).strip() and (hx or str(cl.value).strip().upper() in ("START", "END")):',
                '                            if len(labeled) < 30:',
                '                                labeled.append(f"{cl.coordinate}={str(cl.value).strip()}(hex={hx})")',
                '                if ccounts:',
                '                    top_c = ", ".join(f"#{k}:{v}" for k, v in sorted(ccounts.items(), key=lambda x: -x[1])[:15])',
                '                    print(f"[CELL FILL COLORS - {s}]: {top_c}")',
                '                    if labeled: print(f"[LABELED/STYLED CELLS - {s}]: " + ", ".join(labeled))',
                '        except Exception:',
                '            pass',
                'else:',
                '    df = pd.read_csv(p)',
                '    print(f"Kích thước: {df.shape[0]} hàng x {df.shape[1]} cột")',
                '    print("Cột:", list(df.columns))',
                '    dump_df(df)'
            ].join('\n');
            fs.writeFileSync(scriptFile, pyCode, 'utf8');
            let summary = '';
            try {
                const { stdout } = await execFileAsync('python', [scriptFile], { encoding: 'utf8', timeout: 30000, maxBuffer: 10 * 1024 * 1024 });
                summary = stdout || '';
            } finally {
                try { if (fs.existsSync(scriptFile)) fs.unlinkSync(scriptFile); } catch (e) {}
            }
            return `[UNIVERSAL SPREADSHEET INGESTION - BẢNG TÍNH ${baseName}]\n⚠️ IMPORTANT: The complete untruncated file "${baseName}" is staged directly in your Python RUN_CODE working directory. NEVER conclude data is missing or truncated from a markdown preview — ALWAYS run Python (pandas / openpyxl) via RUN_CODE to inspect ALL sheets, rows, and columns directly!\n\n${summary}`;
        } catch (err) {
            orchestrator.log(`⚠️ Lỗi đọc spreadsheet [${baseName}]: ${err.message}`);
            return null;
        }
    }

    // 3. TỆP VĂN BẢN CẤU TRÚC / CODE (.json, .jsonld, .xml, .txt, .md, .py, .yaml)
    if (['.json', '.jsonld', '.xml', '.txt', '.md', '.py', '.html', '.yaml', '.yml'].includes(ext)) {
        try {
            if (stat.size <= 250000) {
                const text = fs.readFileSync(attPath, 'utf8');
                return `[UNIVERSAL DOCUMENT INGESTION - TỆP ${baseName}]:\n\`\`\`${ext.replace('.', '')}\n${text.slice(0, 45000)}\n\`\`\``;
            }
        } catch (err) {
            orchestrator.log(`⚠️ Lỗi đọc text document [${baseName}]: ${err.message}`);
        }
    }

    // 4. TÀI LIỆU VĂN PHÒNG (.pptx, .docx, .pdf)
    if (['.pptx', '.docx', '.pdf'].includes(ext)) {
        try {
            const docEngine = path.join(ROOT_DIR, 'utils', 'universal_document_engine.py');
            if (fs.existsSync(docEngine)) {
                const docAction = ext === '.pptx' ? 'all_slides' : 'extract_all';
                const { stdout } = await execFileAsync('python', [docEngine, '--file', attPath, '--action', docAction], { encoding: 'utf8', timeout: 45000, maxBuffer: 10 * 1024 * 1024 });
                if (stdout && stdout.trim().length > 20) {
                    let formatted = stdout.trim();
                    try {
                        const parsed = JSON.parse(formatted);
                        if (parsed && (parsed.status === 'ok' || parsed.success === true)) {
                            if (parsed.full_content) {
                                formatted = parsed.full_content;
                            } else if (Array.isArray(parsed.pages)) {
                                formatted = parsed.pages.map(p => `--- [PAGE ${p.page}] ---\n${p.text || ''}${Array.isArray(p.tables) && p.tables.length ? '\n[TABLES]:\n' + p.tables.join('\n\n') : ''}`).join('\n\n');
                            } else if (Array.isArray(parsed.slides)) {
                                formatted = parsed.slides.map(s => `[SLIDE ${s.slide}]: ${s.text || ''}`).join('\n');
                            } else {
                                formatted = parsed.full_text || parsed.text || parsed.summary || parsed.first_page_preview || parsed.preview || JSON.stringify(parsed.data || parsed, null, 2);
                            }
                        }
                    } catch (e) {}
                    return `[UNIVERSAL DOCUMENT INGESTION - TỆP ${baseName}]:\n${String(formatted).slice(0, 30000)}`;
                }
            }
        } catch (err) {
            orchestrator.log(`⚠️ Lỗi đọc tài liệu [${baseName}]: ${err.message}`);
        }
    }

    // 5. MULTIMODAL MEDIA (.mp3, .wav, .m4a, .png, .jpg, .jpeg, .webp, .mp4, .mov, .mkv, .webm)
    if (['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.mkv', '.webm', '.avi'].includes(ext)) {
        const isImageExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
        if (isImageExt) {
            return `[NATIVE MULTIMODAL IMAGE ATTACHED & STAGED IN SANDBOX - "${baseName}" (${Math.round(stat.size / 1024)}KB)]:\nThe original raw image is passed directly in your multimodal visual context AND staged in your current working directory as "${baseName}". Inspect the image directly with high precision; for geometry, chess boards, grids, pixel coordinates, colors, or small fine-print OCR, use RUN_CODE with cv2 / PIL / numpy directly on "${baseName}" (e.g. cv2.imread("${baseName}")) to crop, zoom, or measure programmatically.`;
        }
        const isAudioExt = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'].includes(ext);
        orchestrator._audioTranscriptCache = orchestrator._audioTranscriptCache || new Map();
        if (isAudioExt && orchestrator._audioTranscriptCache.has(attPath)) {
            const cachedTr = orchestrator._audioTranscriptCache.get(attPath);
            if (cachedTr) {
                return `[UNIVERSAL MULTIMODAL MEDIA INGESTION - TỆP ${baseName} (AUDIO)]:\nBẢN GHI ÂM (AUDIO TRANSCRIPTION):\n${cachedTr.slice(0, 30000)}`;
            }
            return null;
        }
        try {
            const enginePath = path.join(ROOT_DIR, 'utils', 'universal_media_engine.py');
            const tempDir = path.join(ROOT_DIR, 'output', 'sandbox_scripts');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            const tmpJson = path.join(tempDir, `media_ingest_${Date.now()}_${Math.random().toString(36).substr(2, 6)}.json`);

            const taskQuery = (userTaskQuery || '').replace(/[\r\n\t"'\\]+/g, ' ').slice(0, 300).trim();
            await execFileAsync('python', [
                enginePath,
                '--action', 'inspect_media',
                '--file', attPath,
                '--query', taskQuery,
                '--out-json', tmpJson
            ], { timeout: isAudioExt ? 90000 : 45000, maxBuffer: 10 * 1024 * 1024 });

            if (fs.existsSync(tmpJson)) {
                const rawJson = fs.readFileSync(tmpJson, 'utf8');
                try { fs.unlinkSync(tmpJson); } catch (e) {}
                const mediaRes = JSON.parse(rawJson);
                if (mediaRes && mediaRes.status === 'ok') {
                    let contentDetails = '';
                    if (mediaRes.media_type === 'audio' && mediaRes.data?.transcript) {
                        orchestrator._audioTranscriptCache.set(attPath, mediaRes.data.transcript);
                        contentDetails = `BẢN GHI ÂM (AUDIO TRANSCRIPTION):\n${mediaRes.data.transcript}`;
                    } else if (mediaRes.media_type === 'image' && mediaRes.data?.analysis) {
                        contentDetails = `MÔ TẢ THỊ GIÁC & OCR (IMAGE PERCEPTION & OCR):\n${mediaRes.data.analysis}`;
                    } else if (mediaRes.media_type === 'video' && mediaRes.data) {
                        contentDetails = `TIẾN TRÌNH VIDEO (VIDEO TIMELINE):\n${mediaRes.data.visual_timeline || ''}\n\nLỜI THOẠI:\n${mediaRes.data.spoken_transcript || ''}`;
                    } else {
                        contentDetails = mediaRes.summary || JSON.stringify(mediaRes.data || mediaRes);
                    }

                    return `[UNIVERSAL MULTIMODAL MEDIA INGESTION - TỆP ${baseName} (${mediaRes.media_type.toUpperCase()})]:\n${contentDetails.slice(0, 30000)}`;
                }
            }
            if (isAudioExt) orchestrator._audioTranscriptCache.set(attPath, '');
        } catch (err) {
            if (isAudioExt) orchestrator._audioTranscriptCache.delete(attPath);
            orchestrator.log(`⚠️ Lỗi ingest media [${baseName}]: ${err.message}`);
        }
    }

    return null;
}

module.exports = {
    stageFileIntoSandbox,
    transcribeAudioCached,
    ingestAttachmentUniversal
};
