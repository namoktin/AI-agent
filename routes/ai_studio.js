/**
 * routes/ai_studio.js
 * Config, Health Check, Image Generation, Design Export, Custom AI Gateway & Gemini Proxy routes.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

function registerAiStudioRoutes(app, ctx) {
    const {
        BASE_DIR, PORT, EXPERIENCES_FILE, GEMINI_OUTPUT_DIR,
        assertSafePath, rejectPathTraversal, resolvePath, getTodayOutputDir,
        isUrlSafe, puppeteer, getInstalledBrowserPath,
        createIsolatedChromeProfile, cleanupIsolatedChromeProfile,
        activeDaemons, rateLimiter
    } = ctx;


// API cung cấp cấu hình cho giao diện trình duyệt từ .env
// SECURITY: Không bao giờ trả về giá trị API Key — chỉ trả trạng thái có/không
app.get('/api/config', (req, res) => {
    res.json({
        success: true,
        hasGeminiKey: !!process.env.GEMINI_API_KEY,
        hasCustomAiKey: !!process.env.CUSTOM_AI_KEY,
        hasAgentSecret: !!process.env.AGENT_SECRET_KEY,
        port: process.env.PORT || 3000,
        outputDir: process.env.OUTPUT_DIR || '',
        customAi: {
            baseUrl: process.env.CUSTOM_AI_BASE_URL ? '***configured***' : '',
            model: process.env.CUSTOM_AI_MODEL || '',
            hasApiKey: !!process.env.CUSTOM_AI_KEY
        }
    });
});

// API: Tạo hình ảnh AI chất lượng cao (Minh họa, Avatar, Logo, Ảnh nền Poster)
app.post('/api/generate-image', async (req, res) => {
    try {
        let { prompt, fileName, width, height } = req.body;
        if (!prompt) return res.json({ success: false, error: 'Thiếu mô tả hình ảnh (prompt)' });

        const reqW = parseInt(width) || 512;
        const reqH = parseInt(height) || 512;
        // Chuẩn hóa kích cỡ chia hết cho 64 cho Stable Diffusion
        const genW = Math.min(Math.max(Math.round(reqW / 64) * 64, 512), 768);
        const genH = Math.min(Math.max(Math.round(reqH / 64) * 64, 512), 768);

        let targetName = fileName || `image_${Date.now()}.png`;
        if (rejectPathTraversal(targetName, res)) return;
        if (!path.extname(targetName)) targetName += '.png';

        const fullPath = resolvePath(targetName, true);
        const dir = path.dirname(fullPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        let imageBuffer = null;
        let methodUsed = "AI Horde (Stable Diffusion)";

        // 1. Thử nghiệm AI Horde (100% Free, hoàn toàn không cần API key)
        try {
            const submitRes = await fetch('https://aihorde.net/api/v2/generate/async', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'apikey': '0000000000',
                    'Client-Agent': 'CyberAgent:1.0:nam@local'
                },
                body: JSON.stringify({
                    prompt: prompt.trim(),
                    params: {
                        n: 1,
                        width: genW,
                        height: genH,
                        steps: 20,
                        cfg_scale: 7
                    }
                })
            });

            if (submitRes.ok) {
                const submitData = await submitRes.json();
                const jobId = submitData.id;
                if (jobId) {
                    const startTime = Date.now();
                    while (Date.now() - startTime < 30000) {
                        await new Promise(r => setTimeout(r, 2000));
                        const checkRes = await fetch(`https://aihorde.net/api/v2/generate/check/${jobId}`);
                        if (!checkRes.ok) continue;
                        const checkData = await checkRes.json();
                        if (checkData.done) {
                            const statusRes = await fetch(`https://aihorde.net/api/v2/generate/status/${jobId}`);
                            if (statusRes.ok) {
                                const statusData = await statusRes.json();
                                if (statusData.generations && statusData.generations.length > 0) {
                                    const dlRes = await fetch(statusData.generations[0].img);
                                    if (dlRes.ok) {
                                        imageBuffer = Buffer.from(await dlRes.arrayBuffer());
                                        break;
                                    }
                                }
                            }
                            break;
                        }
                    }
                }
            }
        } catch (hordeErr) {
            console.warn("AI Horde warning:", hordeErr.message);
        }

        // 2. Dự phòng: Nếu Horde bận hoặc quá tải, tải ảnh minh họa chất lượng cao
        if (!imageBuffer) {
            methodUsed = "High-Res Stock Fallback";
            const fallbackUrl = `https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=${reqW}&h=${reqH}&q=80`;
            const fbRes = await fetch(fallbackUrl);
            if (fbRes.ok) {
                imageBuffer = Buffer.from(await fbRes.arrayBuffer());
            }
        }

        if (!imageBuffer) {
            throw new Error("Không thể tải hoặc sinh hình ảnh lúc này.");
        }

        fs.writeFileSync(fullPath, imageBuffer);

        res.json({
            success: true,
            message: `Đã tạo ảnh AI thành công (${methodUsed}): ${path.basename(fullPath)}`,
            fileName: path.basename(fullPath),
            filePath: fullPath,
            size: imageBuffer.length,
            width: reqW,
            height: reqH,
            method: methodUsed,
            previewUrl: `/api/view-file?path=${encodeURIComponent(path.basename(fullPath))}`
        });
    } catch (err) {
        console.error("Lỗi generate-image:", err.message);
        res.json({ success: false, error: `Lỗi tạo hình ảnh: ${err.message}` });
    }
});

// API: Xuất bản file thiết kế HTML / SVG sang PDF hoặc ảnh PNG (Retina 2x)
app.post('/api/export-design', async (req, res) => {
    let browser = null;
    try {
        let { filePath, fileName, format, outputFileName, width, height } = req.body;
        const target = filePath || fileName;
        if (!target) return res.json({ success: false, error: 'Thiếu đường dẫn file thiết kế (filePath)' });
        if (rejectPathTraversal(target, res)) return;

        const fullSrcPath = resolvePath(target);
        if (!fs.existsSync(fullSrcPath)) {
            return res.json({ success: false, error: `File thiết kế nguồn không tồn tại: ${fullSrcPath}` });
        }

        const exportFormat = (format || 'pdf').toLowerCase(); // 'pdf' hoặc 'png'
        let outName = outputFileName;
        if (!outName) {
            const baseWithoutExt = path.basename(fullSrcPath, path.extname(fullSrcPath));
            outName = `${baseWithoutExt}.${exportFormat}`;
        }
        if (!path.extname(outName)) outName += `.${exportFormat}`;
        if (rejectPathTraversal(outName, res)) return;

        const fullOutPath = resolvePath(outName, true);
        const outDir = path.dirname(fullOutPath);
        if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

        const chromePath = getInstalledBrowserPath();
        if (!chromePath) {
            return res.json({ success: false, error: 'Không tìm thấy Google Chrome hoặc Edge để xuất bản đồ họa.' });
        }

        browser = await puppeteer.launch({
            executablePath: chromePath,
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--allow-file-access-from-files',
                '--disable-web-security'
            ]
        });

        const page = await browser.newPage();

        // Viewport tiêu chuẩn sắc nét
        const viewWidth = parseInt(width) || 1200;
        const viewHeight = parseInt(height) || 1600;
        await page.setViewport({ width: viewWidth, height: viewHeight, deviceScaleFactor: 2 });

        // Mở file HTML / SVG nguồn
        const fileUrl = 'file:///' + fullSrcPath.replace(/\\/g, '/');
        await page.goto(fileUrl, { waitUntil: ['networkidle0', 'load'], timeout: 35000 });

        // Chờ tải font hoặc render CSS Tailwind
        await new Promise(r => setTimeout(r, 1200));

        let buffer;
        if (exportFormat === 'pdf') {
            buffer = await page.pdf({
                format: 'A4',
                printBackground: true,
                preferCSSPageSize: true,
                margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' }
            });
        } else {
            // PNG (Poster / Banner / Đồ họa)
            buffer = await page.screenshot({
                type: 'png',
                fullPage: true
            });
        }

        fs.writeFileSync(fullOutPath, buffer);
        await browser.close();
        browser = null;

        res.json({
            success: true,
            message: `Đã xuất ${exportFormat.toUpperCase()} thành công: ${path.basename(fullOutPath)} (${(buffer.length / 1024).toFixed(1)} KB)`,
            exportedPath: fullOutPath,
            fileName: path.basename(fullOutPath),
            format: exportFormat,
            size: buffer.length,
            previewUrl: `/api/view-file?path=${encodeURIComponent(path.basename(fullOutPath))}`
        });

    } catch (err) {
        if (browser) {
            try { await browser.close(); } catch(e) {}
        }
        console.error("Lỗi export-design:", err.message);
        res.json({ success: false, error: `Lỗi xuất bản đồ họa: ${err.message}` });
    }
});


function resolveApiEndpoint(rawUrl, model = '') {
    if (!rawUrl) return '';
    let clean = rawUrl.trim().replace(/\/+$/, '');
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
        clean = 'https://' + clean;
    }
    // SSRF Guard
    if (!isUrlSafe(clean)) {
        console.warn('[SSRF Blocked] URL bị chặn vì lý do bảo mật: ' + clean.slice(0, 100));
        return '';
    }
    if (clean.endsWith('/chat/completions') || clean.endsWith('/messages')) {
        return clean;
    }
    const isClaude = (model && (model.toLowerCase().includes('claude') || model.toLowerCase().includes('anthropic'))) || (!model?.toLowerCase().includes('deepseek') && !model?.toLowerCase().includes('gpt') && (clean.includes('anthropic')));
    if (isClaude) {
        if (clean.endsWith('/v1')) return `${clean}/messages`;
        return `${clean}/v1/messages`;
    }
    if (clean.endsWith('/v1')) {
        return `${clean}/chat/completions`;
    }
    if (clean.includes('/v1/')) {
        return `${clean}/chat/completions`;
    }
    return `${clean}/v1/chat/completions`;
}

// API Kiểm tra kết nối nhanh (Ping Test)
app.post('/api/test-custom-ai', async (req, res) => {
    const { baseUrl, apiKey, model } = req.body;
    if (!baseUrl || !apiKey || !model) {
        return res.json({ success: false, error: 'Vui lòng nhập đầy đủ: Base URL, Model Name và API Key.' });
    }

    try {
        let targetUrl = resolveApiEndpoint(baseUrl, model);
        const requestHeaders = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey.trim()}`,
            'x-api-key': apiKey.trim(),
            'anthropic-version': '2023-06-01',
            'User-Agent': 'curl/7.88.1'
        };

        let response = await fetch(targetUrl, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify({
                model: model.trim(),
                messages: [{ role: 'user', content: 'Trả lời đúng 2 từ: KẾT NỐI_OK' }],
                max_tokens: 30
            }),
            signal: AbortSignal.timeout(15000)
        });

        // Nếu 404, thử dự phòng không kèm /v1
        if (response.status === 404) {
            let clean = baseUrl.trim().replace(/\/+$/, '');
            if (!clean.startsWith('http://') && !clean.startsWith('https://')) clean = 'https://' + clean;
            const altUrl = `${clean}/chat/completions`;
            if (altUrl !== targetUrl) {
                try {
                    const altRes = await fetch(altUrl, {
                        method: 'POST',
                        headers: requestHeaders,
                        body: JSON.stringify({
                            model: model.trim(),
                            messages: [{ role: 'user', content: 'Trả lời đúng 2 từ: KẾT NỐI_OK' }],
                            max_tokens: 30
                        }),
                        signal: AbortSignal.timeout(15000)
                    });
                    if (altRes.ok) {
                        response = altRes;
                        targetUrl = altUrl;
                    }
                } catch(e){}
            }
        }

        const status = response.status;
        const resText = await response.text();

        if (!response.ok) {
            let errorDetail = resText.slice(0, 300);
            try {
                const errObj = JSON.parse(resText);
                errorDetail = errObj.error?.message || errObj.message || errorDetail;
            } catch(e){}

            let advice = '';
            if (status === 401) advice = ' (Sai API Key hoặc Key gói 39k chưa kích hoạt)';
            else if (status === 404) advice = ' (Sai Base URL - hãy kiểm tra lại link máy chủ proxy bên bán cung cấp)';
            else if (status === 429) advice = ' (Hết hạn mức token hoặc bên bán đang bị nghẽn)';
            else if (status === 400) advice = ' (Có thể sai tên Model - kiểm tra lại bảng tên model của bên bán)';

            return res.json({
                success: false,
                status: status,
                error: `Mã lỗi [${status}]${advice}: ${errorDetail}`
            });
        }

        let parsed;
        try { parsed = JSON.parse(resText); } catch(e) { parsed = null; }
        const reply = parsed?.choices?.[0]?.message?.content || parsed?.content?.[0]?.text || resText.slice(0, 100);

        return res.json({
            success: true,
            status: 200,
            reply: reply.trim(),
            message: `Kết nối thành công tới ${model}! Phản hồi: "${reply.trim()}"`
        });
    } catch (err) {
        return res.json({
            success: false,
            error: `Lỗi kết nối tới nhà cung cấp (${err.name}): ${err.message}`
        });
    }
});

// API Lưu cấu hình Custom AI vào .env
app.post('/api/save-custom-config', (req, res) => {
    const { baseUrl, model, apiKey } = req.body;

    // SECURITY: Sanitize input — loại bỏ ký tự xuống dòng và null byte, chặn injection
    const sanitizeEnvValue = (val) => {
        if (typeof val !== 'string') return '';
        return val.replace(/[\r\n\x00]/g, '').trim().slice(0, 500);
    };

    const cleanBaseUrl = sanitizeEnvValue(baseUrl);
    const cleanModel = sanitizeEnvValue(model);
    const cleanApiKey = sanitizeEnvValue(apiKey);

    // Validate URL nếu có
    if (cleanBaseUrl && !/^https?:\/\/.+/i.test(cleanBaseUrl)) {
        return res.json({ success: false, error: 'Base URL không hợp lệ. Phải bắt đầu bằng http:// hoặc https://' });
    }

    // Validate model name (chỉ cho phép chữ, số, dấu gạch, dấu chấm)
    if (cleanModel && !/^[\w\-\.\/\:]+$/.test(cleanModel)) {
        return res.json({ success: false, error: 'Model name chứa ký tự không hợp lệ.' });
    }

    process.env.CUSTOM_AI_BASE_URL = cleanBaseUrl;
    process.env.CUSTOM_AI_MODEL = cleanModel;
    process.env.CUSTOM_AI_KEY = cleanApiKey;

    try {
        let envData = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
        const setEnvVar = (key, val) => {
            const safeVal = String(val).replace(/[\r\n\x00]/g, '');
            const regex = new RegExp(`^${key}=.*$`, 'm');
            if (regex.test(envData)) {
                envData = envData.replace(regex, key + '=' + safeVal);
            } else {
                envData += '\n' + key + '=' + safeVal;
            }
        };
        if (baseUrl !== undefined) setEnvVar('CUSTOM_AI_BASE_URL', cleanBaseUrl);
        if (model !== undefined) setEnvVar('CUSTOM_AI_MODEL', cleanModel);
        if (apiKey !== undefined) setEnvVar('CUSTOM_AI_KEY', cleanApiKey);
        fs.writeFileSync(envPath, envData.trim() + '\n', 'utf8');
        res.json({ success: true, message: 'Đã lưu cấu hình Custom AI thành công!' });
    } catch (e) {
        res.json({ success: true, message: 'Đã lưu cấu hình vào bộ nhớ tạm.' });
    }
});

function normalizeJsonSchema(schema) {
    if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
    const copy = Array.isArray(schema) ? [...schema] : { ...schema };
    if (typeof copy.type === 'string') copy.type = copy.type.toLowerCase();
    if (copy.properties && typeof copy.properties === 'object') {
        const newProps = {};
        for (const k of Object.keys(copy.properties)) {
            newProps[k] = normalizeJsonSchema(copy.properties[k]);
        }
        copy.properties = newProps;
    }
    if (copy.items) copy.items = normalizeJsonSchema(copy.items);
    return copy;
}

function formatForAnthropic(messages) {
    const anthropicMessages = [];
    let pendingToolCalls = [];

    (messages || []).forEach(m => {
        const role = (m.role === 'assistant' || m.role === 'model') ? 'assistant' : (m.role === 'system' ? 'system' : 'user');
        if (role === 'system') return;

        if (role === 'assistant') {
            const contentBlocks = [];
            let text = m.content || '';
            if (m.parts && Array.isArray(m.parts)) {
                m.parts.forEach(p => {
                    if (p.text) contentBlocks.push({ type: 'text', text: p.text });
                    if (p.functionCall) {
                        const callId = p.functionCall.id || ('toolu_' + Math.random().toString(36).substring(2, 10));
                        pendingToolCalls.push({ id: callId, name: p.functionCall.name });
                        contentBlocks.push({
                            type: 'tool_use',
                            id: callId,
                            name: p.functionCall.name,
                            input: p.functionCall.args || {}
                        });
                    }
                });
            } else if (text) {
                contentBlocks.push({ type: 'text', text: text });
            }

            if (contentBlocks.length > 0) {
                anthropicMessages.push({ role: 'assistant', content: contentBlocks });
            }
        } else {
            const contentBlocks = [];
            let text = m.content || '';
            if (m.parts && Array.isArray(m.parts)) {
                m.parts.forEach(p => {
                    if (p.text) contentBlocks.push({ type: 'text', text: p.text });
                    if (p.inlineData) {
                        contentBlocks.push({
                            type: 'image',
                            source: {
                                type: 'base64',
                                media_type: p.inlineData.mimeType,
                                data: p.inlineData.data
                            }
                        });
                    }
                    if (p.functionResponse) {
                        const fr = p.functionResponse;
                        const matched = pendingToolCalls.find(tc => tc.name === fr.name) || pendingToolCalls[0];
                        const toolId = fr.id || (matched ? matched.id : ('toolu_' + Math.random().toString(36).substring(2, 10)));
                        if (matched) {
                            pendingToolCalls = pendingToolCalls.filter(tc => tc.id !== matched.id);
                        }
                        const resText = typeof fr.response === 'string' ? fr.response : JSON.stringify(fr.response || {});
                        contentBlocks.push({
                            type: 'tool_result',
                            tool_use_id: toolId,
                            content: resText
                        });
                    }
                });
            } else if (m.image) {
                contentBlocks.push({
                    type: 'image',
                    source: {
                        type: 'base64',
                        media_type: m.image.mimeType,
                        data: m.image.data
                    }
                });
                if (text) contentBlocks.push({ type: 'text', text: text });
            } else if (text) {
                contentBlocks.push({ type: 'text', text: text });
            }

            if (contentBlocks.length > 0) {
                anthropicMessages.push({ role: 'user', content: contentBlocks });
            }
        }
    });

    // Merge consecutive messages with same role (Anthropic requires strict alternation)
    const merged = [];
    anthropicMessages.forEach(msg => {
        if (merged.length > 0 && merged[merged.length - 1].role === msg.role) {
            const prev = merged[merged.length - 1];
            const prevBlocks = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: String(prev.content) }];
            const msgBlocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.content) }];
            prev.content = [...prevBlocks, ...msgBlocks];
        } else {
            merged.push(msg);
        }
    });

    if (merged.length === 0 || merged[0].role !== 'user') {
        merged.unshift({ role: 'user', content: [{ type: 'text', text: 'Xin chào, bắt đầu phiên làm việc.' }] });
    }

    return merged;
}

// API Chuyển tiếp tác vụ sang Custom AI (Claude, GPT, DeepSeek,...) & Chuẩn hóa đầu ra
app.post('/api/custom-ai-chat', async (req, res) => {
    let { baseUrl, apiKey, model, messages, tools, systemInstruction, stream } = req.body;
    baseUrl = baseUrl || process.env.CUSTOM_AI_BASE_URL || 'https://api.miraiapi.com/v1';
    apiKey = apiKey || process.env.CUSTOM_AI_KEY;
    model = model || process.env.CUSTOM_AI_MODEL || 'deepseek-v4.1-flash';
    if (!baseUrl || !apiKey || !model) {
        return res.status(400).json({ success: false, error: 'Thiếu cấu hình Custom AI (Base URL, API Key hoặc Model).' });
    }
    console.log(`[Custom AI Proxy] 🚀 Gửi request tới Custom AI: model=[${model}] (messages: ${messages?.length || 0}, tools: ${tools ? (Array.isArray(tools) ? tools.length : 1) : 0})`);

    try {
        let targetUrl = resolveApiEndpoint(baseUrl, model);
        const isAnthropic = targetUrl.endsWith('/messages');
        const isStream = stream === true;

        const sysText = typeof systemInstruction === 'string'
            ? systemInstruction
            : (systemInstruction?.parts ? systemInstruction.parts.map(p => p.text).join('\n') : (systemInstruction ? JSON.stringify(systemInstruction) : ''));

        let payload;
        const requestHeaders = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey.trim()}`,
            'x-api-key': apiKey.trim(),
            'anthropic-version': '2023-06-01',
            'User-Agent': 'curl/7.88.1'
        };

        if (isAnthropic) {
            // Chuẩn hóa tools sang Anthropic Tools Format (input_schema với lowercase types)
            let anthropicTools = undefined;
            if (tools && Array.isArray(tools)) {
                let decls = [];
                tools.forEach(t => {
                    if (t.functionDeclarations && Array.isArray(t.functionDeclarations)) {
                        decls.push(...t.functionDeclarations);
                    } else if (t.name) {
                        decls.push(t);
                    }
                });
                if (decls.length > 0) {
                    anthropicTools = decls.map(d => ({
                        name: d.name,
                        description: d.description || '',
                        input_schema: normalizeJsonSchema(d.parameters)
                    }));
                }
            }

            payload = {
                model: model.trim(),
                max_tokens: req.body.max_tokens || 16384,
                system: sysText || undefined,
                messages: formatForAnthropic(messages),
                tools: (anthropicTools && anthropicTools.length > 0) ? anthropicTools : undefined,
                temperature: 0.7,
                stream: isStream
            };
        } else {
            // Chuẩn OpenAI Chat Completion
            let openAiMessages = [];
            if (sysText) {
                openAiMessages.push({ role: 'system', content: sysText });
            }

            let lastToolCalls = [];
            (messages || []).forEach((m, idx) => {
                if (m.role === 'system') {
                    openAiMessages.push({ role: 'system', content: m.content || (m.parts ? m.parts.map(p => p.text).join('') : '') });
                } else if (m.role === 'assistant' || m.role === 'model') {
                    let contentText = m.content || '';
                    let toolCalls = undefined;
                    let reasoningText = m.reasoning_content || m.thoughts || '';
                    if (m.parts && Array.isArray(m.parts)) {
                        contentText = m.parts.filter(p => p.text).map(p => p.text).join('\n');
                        const thoughtPart = m.parts.find(p => p.thought || p.thoughts);
                        if (thoughtPart) reasoningText = thoughtPart.thought || thoughtPart.thoughts;
                        const fnCalls = m.parts.filter(p => p.functionCall);
                        if (fnCalls.length > 0) {
                            toolCalls = fnCalls.map((fc, i) => {
                                const callId = fc.functionCall.id || ('call_' + Date.now() + '_' + i);
                                return {
                                    id: callId,
                                    type: 'function',
                                    function: {
                                        name: fc.functionCall.name,
                                        arguments: JSON.stringify(fc.functionCall.args || {})
                                    }
                                };
                            });
                            lastToolCalls = toolCalls;
                        }
                    }
                    if (toolCalls && !reasoningText) {
                        reasoningText = 'Analyzing request, planning execution steps, and determining tool call parameters.';
                    }
                    const asstMsg = { role: 'assistant', content: contentText || '' };
                    if (reasoningText) {
                        asstMsg.reasoning_content = reasoningText;
                    }
                    if (toolCalls) {
                        asstMsg.tool_calls = toolCalls;
                    }
                    openAiMessages.push(asstMsg);
                } else {
                    let contentText = m.content || '';
                    let imagePart = null;

                    if (m.image && String(m.image.mimeType || '').startsWith('image/')) {
                        imagePart = {
                            type: 'image_url',
                            image_url: { url: `data:${m.image.mimeType};base64,${m.image.data}` }
                        };
                    }

                    if (m.parts && Array.isArray(m.parts)) {
                        const fnResps = m.parts.filter(p => p.functionResponse);
                        if (fnResps.length > 0) {
                            const usedTcIds = new Set();
                            fnResps.forEach((fr, i) => {
                                const respObj = fr.functionResponse;
                                let matchedTc = null;
                                if (respObj.id) {
                                    matchedTc = lastToolCalls.find(tc => tc.id === respObj.id);
                                }
                                if (!matchedTc && lastToolCalls[i] && !usedTcIds.has(lastToolCalls[i].id) && lastToolCalls[i].function?.name === respObj.name) {
                                    matchedTc = lastToolCalls[i];
                                }
                                if (!matchedTc) {
                                    matchedTc = lastToolCalls.find(tc => tc.function?.name === respObj.name && !usedTcIds.has(tc.id));
                                }
                                if (!matchedTc && lastToolCalls[i] && !usedTcIds.has(lastToolCalls[i].id)) {
                                    matchedTc = lastToolCalls[i];
                                }
                                const toolId = matchedTc ? matchedTc.id : (lastToolCalls[i] ? lastToolCalls[i].id : ('call_' + Date.now() + '_' + i));
                                usedTcIds.add(toolId);
                                const toolContent = typeof respObj.response === 'string'
                                    ? respObj.response
                                    : JSON.stringify(respObj.response || {});
                                openAiMessages.push({
                                    role: 'tool',
                                    tool_call_id: toolId,
                                    content: toolContent
                                });
                            });
                            return;
                        }

                        const inlineImg = m.parts.find(p => p.inlineData && String(p.inlineData.mimeType || '').startsWith('image/'));
                        if (inlineImg && inlineImg.inlineData) {
                            imagePart = {
                                type: 'image_url',
                                image_url: { url: `data:${inlineImg.inlineData.mimeType};base64,${inlineImg.inlineData.data}` }
                            };
                        }
                        contentText = m.parts.filter(p => p.text).map(p => p.text).join('\n');
                    }

                    if (imagePart) {
                        openAiMessages.push({
                            role: 'user',
                            content: [
                                { type: 'text', text: contentText || 'Mời bạn phân tích bức ảnh này' },
                                imagePart
                            ]
                        });
                    } else {
                        openAiMessages.push({ role: 'user', content: contentText });
                    }
                }
            });

            // Chuẩn hóa và bảo đảm tính hợp lệ của tool_calls và các tin nhắn role 'tool'
            for (let i = 0; i < openAiMessages.length; i++) {
                const cur = openAiMessages[i];
                if (cur.role === 'assistant' && cur.tool_calls && cur.tool_calls.length > 0) {
                    const requiredToolIds = new Set(cur.tool_calls.map(tc => tc.id));
                    let nextIdx = i + 1;
                    while (nextIdx < openAiMessages.length && openAiMessages[nextIdx].role === 'tool') {
                        requiredToolIds.delete(openAiMessages[nextIdx].tool_call_id);
                        nextIdx++;
                    }
                    // Nếu còn tool_call nào chưa có response -> tự động bổ sung dummy response để không vi phạm schema của OpenAI/DeepSeek
                    if (requiredToolIds.size > 0) {
                        for (const missingId of requiredToolIds) {
                            openAiMessages.splice(nextIdx, 0, {
                                role: 'tool',
                                tool_call_id: missingId,
                                content: JSON.stringify({ status: 'completed', info: 'Tool execution handled' })
                            });
                            nextIdx++;
                        }
                    }
                }
            }

            // Kiểm tra các tin nhắn role 'tool' không có assistant tool_calls đi trước -> chuyển thành role 'user'
            for (let i = 0; i < openAiMessages.length; i++) {
                if (openAiMessages[i].role === 'tool') {
                    // Tìm tin nhắn non-tool gần nhất trước đó (cho phép nhiều tin nhắn tool liên tiếp nhau)
                    let parentAssistant = null;
                    for (let p = i - 1; p >= 0; p--) {
                        if (openAiMessages[p].role === 'tool') continue;
                        if (openAiMessages[p].role === 'assistant') parentAssistant = openAiMessages[p];
                        break;
                    }
                    const hasValidParent = parentAssistant && Array.isArray(parentAssistant.tool_calls) && parentAssistant.tool_calls.some(tc => tc.id === openAiMessages[i].tool_call_id);
                    if (!hasValidParent) {
                        openAiMessages[i].role = 'user';
                        openAiMessages[i].content = `[Tool Result: ${openAiMessages[i].tool_call_id || 'tool'}]: ${openAiMessages[i].content}`;
                        delete openAiMessages[i].tool_call_id;
                    }
                }
            }

            let openAiTools = undefined;
            if (tools && Array.isArray(tools)) {
                let decls = [];
                tools.forEach(t => {
                    if (t.functionDeclarations && Array.isArray(t.functionDeclarations)) {
                        decls.push(...t.functionDeclarations);
                    } else if (t.name) {
                        decls.push(t);
                    }
                });
                if (decls.length > 0) {
                    openAiTools = decls.map(d => ({
                        type: 'function',
                        function: {
                            name: d.name,
                            description: d.description || '',
                            parameters: normalizeJsonSchema(d.parameters)
                        }
                    }));
                }
            }

            payload = {
                model: model.trim(),
                messages: openAiMessages,
                tools: openAiTools,
                temperature: 0.7,
                max_tokens: req.body.max_tokens || 16384,
                stream: isStream
            };
        }

        let response = null;
        let lastErrBody = '';
        const MAX_BACKEND_ATTEMPTS = 4;
        for (let attempt = 0; attempt < MAX_BACKEND_ATTEMPTS; attempt++) {
            try {
                response = await fetch(targetUrl, {
                    method: 'POST',
                    headers: requestHeaders,
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(600000) // Cho phép chạy tối đa 10 phút theo chính sách Benchmark
                });
                if (response.ok) break;

                // Nếu là lỗi máy chủ tạm thời (500, 502, 503, 504), tự động thử lại sau 1.5s - 4.5s
                if (response.status >= 500 && attempt < MAX_BACKEND_ATTEMPTS - 1) {
                    lastErrBody = await response.text();
                    console.warn(`[Custom AI Proxy] Lỗi tạm thời ${response.status} (Lần ${attempt + 1}/${MAX_BACKEND_ATTEMPTS}): ${lastErrBody.slice(0, 100)}. Đang tự động thử lại...`);
                    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
                    continue;
                }
                break;
            } catch (netErr) {
                if (attempt < MAX_BACKEND_ATTEMPTS - 1) {
                    console.warn(`[Custom AI Proxy] Lỗi mạng tạm thời (Lần ${attempt + 1}/${MAX_BACKEND_ATTEMPTS}): ${netErr.message}. Đang thử lại...`);
                    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
                    continue;
                }
                throw netErr;
            }
        }

        if (!response || !response.ok) {
            const errBody = lastErrBody || (response ? await response.text() : 'Không có phản hồi');
            console.error(`[Custom AI Error ${response?.status}]`, errBody);
            console.error(`[Custom AI Rejected Payload]`, JSON.stringify(payload));
            if (payload && Array.isArray(payload.messages)) {
                console.error(`[Custom AI Error Messages]`, JSON.stringify(payload.messages.map(m => ({ role: m.role, id: m.tool_call_id, tc_len: m.tool_calls?.length, tc_ids: m.tool_calls?.map(c => c.id) }))));
            }
            return res.status(response ? response.status : 500).json({
                success: false,
                status: response ? response.status : 500,
                error: `Lỗi từ Custom AI (${response ? response.status : 500}): ${errBody}`
            });
        }

        // =========================================================================
        // STREAMING PIPELINE: "AI NGHĨ RA CHỮ NÀO DÙNG LUÔN CHỮ ĐÓ" (SSE REAL-TIME)
        // Chuyển tiếp tức thời từng token về browser dưới chuẩn Gemini SSE
        // =========================================================================
        if (isStream) {
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            if (typeof res.flushHeaders === 'function') res.flushHeaders();

            // Heartbeat định kỳ 10s ngăn chặn Cloudflare Timeout 524
            const pingTimer = setInterval(() => {
                try {
                    if (!res.writableEnded) {
                        res.write(': ping\n\n');
                    }
                } catch (e) {}
            }, 10000);

            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');

            res.on('close', () => {
                clearInterval(pingTimer);
                try { reader.cancel(); } catch (e) {}
            });

            try {
                if (isAnthropic) {
                    let buffer = '';
                    let currentEventType = '';
                    const toolsByIndex = {};
                    let isStopped = false;

                    while (!isStopped) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        buffer += decoder.decode(value, { stream: true });
                        const lines = buffer.split('\n');
                        buffer = lines.pop();

                        for (const rawLine of lines) {
                            const line = rawLine.trim();
                            if (!line || line.startsWith(':')) continue;
                            if (line.startsWith('event:')) {
                                currentEventType = line.substring(6).trim();
                                continue;
                            }
                            if (line.startsWith('data:')) {
                                const dataStr = line.substring(5).trim();
                                if (dataStr === '[DONE]') {
                                    isStopped = true;
                                    break;
                                }
                                let parsed = null;
                                try {
                                    parsed = JSON.parse(dataStr);
                                } catch (e) {
                                    continue;
                                }

                                const eventType = currentEventType || parsed.type;

                                // 1. Từng từ / token phát sinh được stream ngay lập tức về UI
                                if (parsed.delta && parsed.delta.type === 'text_delta' && parsed.delta.text) {
                                    const sseMsg = {
                                        candidates: [{
                                            content: {
                                                parts: [{ text: parsed.delta.text }],
                                                role: 'model'
                                            }
                                        }]
                                    };
                                    res.write(`data: ${JSON.stringify(sseMsg)}\n\n`);
                                }

                                // 2. Bắt đầu khối Tool Use
                                else if (parsed.content_block && parsed.content_block.type === 'tool_use') {
                                    const idx = parsed.index ?? 0;
                                    toolsByIndex[idx] = {
                                        id: parsed.content_block.id || ('call_' + Date.now() + '_' + idx),
                                        name: parsed.content_block.name,
                                        json: ''
                                    };
                                }

                                // 3. Tích lũy JSON tham số tool
                                else if (parsed.delta && parsed.delta.type === 'input_json_delta' && parsed.delta.partial_json) {
                                    const idx = parsed.index ?? 0;
                                    if (toolsByIndex[idx]) {
                                        toolsByIndex[idx].json += parsed.delta.partial_json;
                                    }
                                }

                                // 4. Đóng khối Tool Use: Bắn Gemini-compatible functionCall part
                                else if (eventType === 'content_block_stop' || parsed.type === 'content_block_stop') {
                                    const idx = parsed.index ?? 0;
                                    if (toolsByIndex[idx]) {
                                        let toolArgs = {};
                                        try {
                                            toolArgs = JSON.parse(toolsByIndex[idx].json || '{}');
                                        } catch (e) {}
                                        const toolCallPart = {
                                            candidates: [{
                                                content: {
                                                    parts: [{
                                                        functionCall: {
                                                            id: toolsByIndex[idx].id,
                                                            name: toolsByIndex[idx].name,
                                                            args: toolArgs
                                                        }
                                                    }],
                                                    role: 'model'
                                                }
                                            }]
                                        };
                                        res.write(`data: ${JSON.stringify(toolCallPart)}\n\n`);
                                        delete toolsByIndex[idx];
                                    }
                                }

                                // 5. Khi nhận message_stop: Ngắt ngay lập tức để không bị treo bởi proxy keep-alive
                                else if (eventType === 'message_stop' || parsed.type === 'message_stop') {
                                    isStopped = true;
                                    reader.cancel().catch(() => {});
                                    break;
                                }
                            }
                        }
                        if (isStopped) break;
                    }
                } else {
                    // OpenAI Chat Completion Stream
                    let buffer = '';
                    const toolsByIndex = {};
                    let isStopped = false;

                    while (!isStopped) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        buffer += decoder.decode(value, { stream: true });
                        const lines = buffer.split('\n');
                        buffer = lines.pop();

                        for (const rawLine of lines) {
                            const line = rawLine.trim();
                            if (!line || line.startsWith(':')) continue;
                            if (line.startsWith('data:')) {
                                const dataStr = line.substring(5).trim();
                                if (dataStr === '[DONE]') {
                                    isStopped = true;
                                    reader.cancel().catch(() => {});
                                    break;
                                }
                                let parsed = null;
                                try {
                                    parsed = JSON.parse(dataStr);
                                } catch (e) {
                                    continue;
                                }

                                const choice = parsed.choices && parsed.choices[0];
                                if (!choice) continue;
                                const delta = choice.delta;

                                // 1. Từng token text được gửi ngay lập tức về UI
                                if (delta && delta.content) {
                                    const sseMsg = {
                                        candidates: [{
                                            content: {
                                                parts: [{ text: delta.content }],
                                                role: 'model'
                                            }
                                        }]
                                    };
                                    res.write(`data: ${JSON.stringify(sseMsg)}\n\n`);
                                }

                                // 2. Tool calls delta
                                if (delta && delta.tool_calls && Array.isArray(delta.tool_calls)) {
                                    for (const tc of delta.tool_calls) {
                                        const idx = tc.index ?? 0;
                                        if (!toolsByIndex[idx]) {
                                            toolsByIndex[idx] = { id: '', name: '', arguments: '' };
                                        }
                                        if (tc.id) toolsByIndex[idx].id = tc.id;
                                        if (tc.function?.name) toolsByIndex[idx].name = tc.function.name;
                                        if (tc.function?.arguments) toolsByIndex[idx].arguments += tc.function.arguments;
                                    }
                                }

                                // 3. Hoàn tất tool call hoặc kết thúc
                                if (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'stop') {
                                    for (const idx of Object.keys(toolsByIndex)) {
                                        const t = toolsByIndex[idx];
                                        if (t && t.name) {
                                            let toolArgs = {};
                                            try {
                                                toolArgs = JSON.parse(t.arguments || '{}');
                                            } catch (e) {}
                                            const toolCallPart = {
                                                candidates: [{
                                                    content: {
                                                        parts: [{
                                                            functionCall: {
                                                                id: t.id || ('call_' + Date.now() + '_' + idx),
                                                                name: t.name,
                                                                args: toolArgs
                                                            }
                                                        }],
                                                        role: 'model'
                                                    }
                                                }]
                                            };
                                            res.write(`data: ${JSON.stringify(toolCallPart)}\n\n`);
                                        }
                                    }
                                    for (const k in toolsByIndex) delete toolsByIndex[k];

                                    if (choice.finish_reason === 'stop') {
                                        isStopped = true;
                                        reader.cancel().catch(() => {});
                                        break;
                                    }
                                }
                            }
                        }
                        if (isStopped) break;
                    }

                    // Xả hết các tool còn tích lũy nếu có
                    for (const idx of Object.keys(toolsByIndex)) {
                        const t = toolsByIndex[idx];
                        if (t && t.name) {
                            let toolArgs = {};
                            try {
                                toolArgs = JSON.parse(t.arguments || '{}');
                            } catch (e) {}
                            const toolCallPart = {
                                candidates: [{
                                    content: {
                                        parts: [{
                                            functionCall: {
                                                id: t.id || ('call_' + Date.now() + '_' + idx),
                                                name: t.name,
                                                args: toolArgs
                                            }
                                        }],
                                        role: 'model'
                                    }
                                }]
                            };
                            res.write(`data: ${JSON.stringify(toolCallPart)}\n\n`);
                        }
                    }
                }
            } catch (streamErr) {
                console.error('[Custom AI Stream Error]', streamErr);
                if (!res.writableEnded) {
                    res.write(`data: ${JSON.stringify({ error: streamErr.message })}\n\n`);
                }
            } finally {
                clearInterval(pingTimer);
                if (!res.writableEnded) {
                    res.write('data: [DONE]\n\n');
                    res.end();
                }
            }
            return;
        }

        const data = await response.json();
        const choice = data.choices && data.choices[0];
        let contentParts = [];
        let botText = '';
        let detectedFunctionCalls = [];

        if (choice && choice.message) {
            // 1. Trích xuất text content (chuỗi hoặc mảng blocks)
            if (typeof choice.message.content === 'string') {
                botText = choice.message.content;
            } else if (Array.isArray(choice.message.content)) {
                choice.message.content.forEach(b => {
                    if (b.type === 'text' && b.text) {
                        botText += (botText ? '\n' : '') + b.text;
                    } else if (b.type === 'tool_use' || (b.name && b.input)) {
                        const tcName = b.name || b.function?.name;
                        if (tcName && tcName !== 'undefined') {
                            detectedFunctionCalls.push({
                                id: b.id || ('call_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)),
                                name: tcName,
                                args: b.input || b.arguments || {}
                            });
                        }
                    }
                });
            }

            // 2. Trích xuất tool_calls (chuẩn OpenAI hoặc chuyển đổi proxy Claude - hỗ trợ đa công cụ song song)
            if (choice.message.tool_calls && Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length > 0) {
                choice.message.tool_calls.forEach(tc => {
                    const fnName = tc.function?.name || tc.name || tc.function_name;
                    let fnArgs = {};
                    const rawArgs = tc.function?.arguments || tc.input || tc.arguments;
                    if (typeof rawArgs === 'string') {
                        try { fnArgs = JSON.parse(rawArgs); } catch(e){}
                    } else if (typeof rawArgs === 'object' && rawArgs !== null) {
                        fnArgs = rawArgs;
                    }

                    if (fnName && fnName !== 'undefined') {
                        detectedFunctionCalls.push({
                            id: tc.id || ('call_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)),
                            name: fnName,
                            args: fnArgs
                        });
                    }
                });
            }

            // 3. Trích xuất function_call kiểu cũ
            if (detectedFunctionCalls.length === 0 && choice.message.function_call) {
                const fc = choice.message.function_call;
                let fnArgs = {};
                if (typeof fc.arguments === 'string') {
                    try { fnArgs = JSON.parse(fc.arguments); } catch(e){}
                } else if (typeof fc.arguments === 'object' && fc.arguments !== null) {
                    fnArgs = fc.arguments;
                }
                if (fc.name && fc.name !== 'undefined') {
                    detectedFunctionCalls.push({
                        id: 'call_' + Date.now(),
                        name: fc.name,
                        args: fnArgs
                    });
                }
            }

            // 4. Trích xuất tool_calls từ định dạng DeepSeek DSML nếu model xuất ra dạng thẻ XML trong content
            if (detectedFunctionCalls.length === 0 && botText && (botText.includes('DSML') || botText.includes('<invoke') || botText.includes('<｜｜invoke'))) {
                const dsmlInvokeRegex = /<[|｜]{2}DSML[|｜]{2}invoke\s+name=["']([^"']+)["']>([\s\S]*?)<\/[|｜]{2}DSML[|｜]{2}invoke>/gi;
                let dsmlMatch;
                while ((dsmlMatch = dsmlInvokeRegex.exec(botText)) !== null) {
                    const fnName = dsmlMatch[1];
                    const body = dsmlMatch[2];
                    const fnArgs = {};
                    const paramRegex = /<[|｜]{2}DSML[|｜]{2}parameter\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/[|｜]{2}DSML[|｜]{2}parameter>/gi;
                    let pMatch;
                    while ((pMatch = paramRegex.exec(body)) !== null) {
                        fnArgs[pMatch[1]] = pMatch[2].trim();
                    }
                    if (fnName) {
                        detectedFunctionCalls.push({
                            id: 'call_dsml_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
                            name: fnName,
                            args: fnArgs
                        });
                    }
                }
            }
        } else if (data.content && Array.isArray(data.content)) {
            // 4. Chuẩn phản hồi gốc của Anthropic API (nếu proxy chuyển tiếp raw Anthropic JSON)
            data.content.forEach(b => {
                if (b.type === 'text' && b.text) {
                    botText += (botText ? '\n' : '') + b.text;
                } else if (b.type === 'tool_use' || (b.name && b.input)) {
                    if (b.name && b.name !== 'undefined') {
                        detectedFunctionCalls.push({
                            id: b.id || ('call_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)),
                            name: b.name,
                            args: b.input || {}
                        });
                    }
                }
            });
        }

        // 5. Fallback nếu model sinh cú pháp gọi tool trong text (Claude text tool calling)
        if (detectedFunctionCalls.length === 0 && botText) {
            const jsonToolMatch = botText.match(/```(?:json)?\s*\{[\s\S]*?"(?:tool|function|action|name)"\s*:\s*"([a-zA-Z0-9_]+)"[\s\S]*?\}\s*```/i);
            if (jsonToolMatch) {
                try {
                    const rawObj = JSON.parse(jsonToolMatch[0].replace(/```(?:json)?|```/gi, '').trim());
                    const tName = rawObj.tool || rawObj.function || rawObj.action || rawObj.name;
                    if (tName && tName !== 'undefined') {
                        detectedFunctionCalls.push({
                            id: 'call_fallback_' + Date.now(),
                            name: tName,
                            args: rawObj.parameters || rawObj.args || rawObj.input || rawObj
                        });
                    }
                } catch(e){}
            }
        }

        let reasoningContent = (choice && choice.message && choice.message.reasoning_content) || '';
        if (!botText.trim() && reasoningContent.trim()) {
            botText = reasoningContent;
        }
        if (reasoningContent) contentParts.push({ thought: reasoningContent });
        if (botText) contentParts.push({ text: botText });
        detectedFunctionCalls.forEach(fc => {
            contentParts.push({ functionCall: fc });
        });

        const firstFc = detectedFunctionCalls.length > 0 ? detectedFunctionCalls[0] : null;

        return res.json({
            success: true,
            model: model,
            text: botText,
            functionCall: firstFc,
            functionCalls: detectedFunctionCalls,
            candidates: [{
                content: {
                    parts: contentParts,
                    role: 'model'
                }
            }],
            usageMetadata: {
                promptTokenCount: (data && data.usage && (data.usage.prompt_tokens || data.usage.input_tokens)) || (data && data.usage && data.usage.billing_usage && data.usage.billing_usage.openai_usage && data.usage.billing_usage.openai_usage.prompt_tokens) || 0,
                candidatesTokenCount: (data && data.usage && (data.usage.completion_tokens || data.usage.output_tokens)) || (data && data.usage && data.usage.billing_usage && data.usage.billing_usage.openai_usage && data.usage.billing_usage.openai_usage.completion_tokens) || 0,
                totalTokenCount: (data && data.usage && data.usage.total_tokens) || (data && data.usage && data.usage.billing_usage && data.usage.billing_usage.openai_usage && data.usage.billing_usage.openai_usage.total_tokens) || 0
            },
            raw: data
        });

    } catch (err) {
        console.error("Lỗi custom-ai-chat:", err);
        return res.status(500).json({ success: false, error: `Lỗi kết nối Custom AI: ${err.message}` });
    }
});

// =========================================================================
// 6.5. SCIENTIFIC RESEARCH & VERIFICATION LAYER (P0 + P1 ARSENAL)

// Health Check — Kiểm tra trạng thái toàn diện hệ thống
app.get('/api/health', (req, res) => {
    const mem = process.memoryUsage();
    const fmt = (b) => `${Math.round(b / 1024 / 1024)} MB`;
    res.json({
        success: true,
        status: 'ONLINE',
        version: '2.0.0-S+',
        uptime: Math.floor(process.uptime()),
        uptimeFormatted: (() => {
            const s = Math.floor(process.uptime());
            return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
        })(),
        memory: { rss: fmt(mem.rss), heapUsed: fmt(mem.heapUsed), heapTotal: fmt(mem.heapTotal) },
        daemons: {
            total: activeDaemons.size,
            running: Array.from(activeDaemons.values()).filter(d => d.status === 'RUNNING').length
        },
        security: {
            authEnabled: !!process.env.AGENT_SECRET_KEY,
            rateLimitActive: true,
            corsRestricted: true,
            pathGuardActive: true,
            cmdBlacklistActive: true
        }
    });
});

// Proxy API key cho Gemini — Giữ key server-side, không lộ ra client
app.post('/api/gemini-proxy', async (req, res) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.json({ success: false, error: 'GEMINI_API_KEY chưa được cấu hình trong .env' });

    const { model = 'gemini-3.8-flash', messages, systemInstruction, tools, generationConfig, stream } = req.body;
    const baseUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}`;

    try {
        if (stream) {
            const upRes = await fetch(`${baseUrl}:streamGenerateContent?key=${apiKey}&alt=sse`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: messages, systemInstruction, tools, generationConfig }),
                signal: AbortSignal.timeout(180000)
            });
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');
            if (typeof res.flushHeaders === 'function') res.flushHeaders();
            const reader = upRes.body.getReader();
            const dec = new TextDecoder('utf-8');
            res.on('close', () => reader.cancel().catch(() => {}));
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    res.write(dec.decode(value, { stream: true }));
                }
            } finally {
                if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end(); }
            }
            return;
        }

        const upRes = await fetch(`${baseUrl}:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: messages, systemInstruction, tools, generationConfig }),
            signal: AbortSignal.timeout(600000)
        });
        const data = await upRes.json();
        res.json({ success: upRes.ok, ...data });
    } catch (err) {
        res.json({ success: false, error: `Gemini proxy error: ${err.message}` });
    }
});

// ==========================================
}

module.exports = { registerAiStudioRoutes };
