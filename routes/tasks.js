/**
 * routes/tasks.js
 * Daemon management, Safe Shell/Code execution, Background Tasks, Video Download & Cookie Vault routes.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { stageFileIntoSandbox } = require('../core/orchestrator/MediaIngestion');

function registerTaskRoutes(app, ctx) {
    const {
        BASE_DIR, GEMINI_OUTPUT_DIR, CHROME_PROFILE_DIR,
        exec, spawn, execSync, execFileAsync,
        activeDaemons, backgroundTaskManager, cookieVault,
        assertSafePath, rejectPathTraversal, resolvePath, getTodayOutputDir,
        parseSafeCommand, runSafeCommand, isUrlSafe,
        getInstalledBrowserPath, cleanChromeProfileLock
    } = ctx;

app.post('/api/manage-daemon', (req, res) => {
    try {
        const { action = 'list', daemonId, command, cwd } = req.body;

        if (action === 'list') {
            const list = Array.from(activeDaemons.entries()).map(([id, d]) => ({
                id,
                command: d.command,
                status: d.status,
                pid: d.process ? d.process.pid : null,
                startTime: d.startTime,
                uptimeSeconds: Math.floor((Date.now() - d.startTime) / 1000),
                logCount: d.logs.length
            }));
            return res.json({ success: true, daemons: list });
        }

        if (action === 'start') {
            if (!command) return res.json({ success: false, error: 'Thiếu lệnh khởi chạy (command)' });
            if (cwd && rejectPathTraversal(cwd, res)) return;
            const id = daemonId || `daemon_${Date.now()}`;
            if (activeDaemons.has(id) && activeDaemons.get(id).status === 'RUNNING') {
                return res.json({ success: false, error: `Daemon ID '${id}' đang chạy rồi. Hãy dừng trước nếu muốn chạy lại.` });
            }

            // SECURITY: Whitelist — Chỉ cho phép chạy node scripts và npm scripts
            const DAEMON_ALLOWED = [
                /^node\s+[\w\-\.\/\\]+\.js\b/i,
                /^npm\s+(start|run)\b/i,
                /^(python|python3|py)\s+[\w\-\.\/\\]+\.py\b/i,
            ];
            if (!DAEMON_ALLOWED.some(p => p.test(command.trim()))) {
                return res.json({ success: false, error: '🚫 Daemon chỉ cho phép chạy: node <file.js>, npm start/run, python <file.py>.' });
            }

            const workDir = cwd ? resolvePath(cwd) : BASE_DIR;
            if (cwd && rejectPathTraversal(cwd, res)) return;
            if (!assertSafePath(workDir, res) || !fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) return;
            const parsed = parseSafeCommand(command);
            if (!parsed) return res.json({ success: false, error: 'Daemon command không nằm trong schema an toàn.' });
            const child = spawn(parsed.file, parsed.args, { cwd: workDir, shell: false, windowsHide: true });

            const daemonRecord = {
                id,
                command,
                process: child,
                status: 'RUNNING',
                startTime: Date.now(),
                workDir,
                logs: []
            };

            const appendLog = (data, type) => {
                const lines = data.toString().split('\n');
                for (const line of lines) {
                    if (line.trim()) {
                        daemonRecord.logs.push(`[${new Date().toLocaleTimeString('vi-VN')}][${type}] ${line}`);
                        if (daemonRecord.logs.length > 500) daemonRecord.logs.shift();
                    }
                }
            };

            child.stdout.on('data', (d) => appendLog(d, 'STDOUT'));
            child.stderr.on('data', (d) => appendLog(d, 'STDERR'));

            child.on('exit', (code, signal) => {
                daemonRecord.status = 'EXITED';
                daemonRecord.exitCode = code;
                daemonRecord.logs.push(`[${new Date().toLocaleTimeString('vi-VN')}][SYSTEM] Tiến trình đã dừng (Exit code: ${code}, Signal: ${signal})`);
            });

            child.on('error', (err) => {
                daemonRecord.status = 'ERROR';
                daemonRecord.logs.push(`[${new Date().toLocaleTimeString('vi-VN')}][ERROR] Lỗi tiến trình: ${err.message}`);
            });

            activeDaemons.set(id, daemonRecord);

            return res.json({
                success: true,
                message: `Đã khởi chạy Daemon '${id}' ngầm thành công!`,
                daemonId: id,
                pid: child.pid,
                command: command,
                workDir: workDir
            });
        }

        if (action === 'stop' || action === 'kill') {
            if (!daemonId) return res.json({ success: false, error: 'Thiếu daemonId' });
            const daemon = activeDaemons.get(daemonId);
            if (!daemon) return res.json({ success: false, error: `Không tìm thấy daemonId '${daemonId}'` });

            if (daemon.status === 'RUNNING' && daemon.process) {
                try {
                    spawn(process.platform === 'win32' ? 'taskkill.exe' : 'kill',
                        process.platform === 'win32' ? ['/pid', String(daemon.process.pid), '/T', '/F'] : ['-KILL', String(daemon.process.pid)],
                        { shell: false, windowsHide: true });
                } catch (e) {
                    daemon.process.kill('SIGKILL');
                }
                daemon.status = 'STOPPED';
                return res.json({ success: true, message: `Đã dừng tiến trình Daemon '${daemonId}' thành công!` });
            }
            return res.json({ success: true, message: `Daemon '${daemonId}' đã ở trạng thái dừng (${daemon.status}).` });
        }

        if (action === 'logs') {
            if (!daemonId) return res.json({ success: false, error: 'Thiếu daemonId' });
            const daemon = activeDaemons.get(daemonId);
            if (!daemon) return res.json({ success: false, error: `Không tìm thấy daemonId '${daemonId}'` });

            const limit = parseInt(req.body.limit) || 50;
            return res.json({
                success: true,
                daemonId,
                status: daemon.status,
                logs: daemon.logs.slice(-limit),
                totalLogs: daemon.logs.length
            });
        }

        if (action === 'status') {
            if (!daemonId) return res.json({ success: false, error: 'Thiếu daemonId' });
            const daemon = activeDaemons.get(daemonId);
            if (!daemon) return res.json({ success: false, error: `Không tìm thấy daemonId '${daemonId}'` });

            return res.json({
                success: true,
                daemonId,
                status: daemon.status,
                pid: daemon.process ? daemon.process.pid : null,
                uptimeSeconds: Math.floor((Date.now() - daemon.startTime) / 1000),
                recentLogs: daemon.logs.slice(-10)
            });
        }

        return res.json({ success: false, error: `Hành động không hợp lệ: ${action}` });
    } catch (err) {
        res.json({ success: false, error: `Lỗi quản lý daemon: ${err.message}` });
    }
});

app.post(['/api/run-cmd', '/api/exec', '/api/execute'], (req, res) => {
    const { command, cwd } = req.body;
    const parsed = parseSafeCommand(command);
    if (!parsed) {
        return res.json({ success: false, output: '🚫 Lệnh bị từ chối: chỉ hỗ trợ command schema an toàn, không qua shell.' });
    }
    if (cwd && rejectPathTraversal(cwd, res)) return;

    const workDir = cwd ? resolvePath(cwd) : getTodayOutputDir();
    if (!assertSafePath(workDir, res) || !fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) return;

    runSafeCommand(command, workDir, (error, stdout, stderr) => {
        const output = (stdout || '') + (stderr ? (stdout ? '\n[STDERR]:\n' : '') + stderr : '');
        res.json({
            success: !error,
            output: output || (error ? `Lỗi thực thi: ${error.message}` : '[Lệnh đã hoàn thành, không có dữ liệu trả về]'),
            exitCode: error ? (error.code || 1) : 0,
            workDir
        });
    });
});

// =======================================================

// API: Kiểm tra xác minh tuyên bố tiến trình ngầm (Anti-Phantom Daemon Gate)
app.post('/api/verify-daemon-claim', (req, res) => {
    const { claimText } = req.body;
    const isClaiming = /tiến trình ngầm|chạy ngầm|đang tải ngầm|tải trong nền|background daemon/i.test(claimText || '');
    const runningList = Array.from(activeDaemons.values()).filter(d => d.status === 'RUNNING');
    
    return res.json({
        success: true,
        claimed: isClaiming,
        hasRunningDaemon: runningList.length > 0,
        runningCount: runningList.length,
        daemons: runningList.map(d => ({
            id: d.id,
            command: d.command,
            pid: d.process ? d.process.pid : null,
            uptimeSeconds: Math.floor((Date.now() - d.startTime) / 1000)
        }))
    });
});


// API: Tải video trực tiếp từ mọi mạng xã hội (Facebook Reels, TikTok, YouTube...)

// =========================================================================
// ANTIGRAVITY-STYLE BACKGROUND TASK ENGINE ENDPOINTS
// =========================================================================
app.get('/api/tasks/list', (req, res) => {
    try {
        const tasks = backgroundTaskManager.listTasks();
        const active = backgroundTaskManager.getActiveTasks();
        res.json({ success: true, tasks, activeCount: active.length });
    } catch(e) {
        res.json({ success: false, error: e.message });
    }
});

app.get('/api/tasks/:id/status', (req, res) => {
    const task = backgroundTaskManager.getTask(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    const logs = backgroundTaskManager.getTaskLogs(req.params.id, 50);
    res.json({ success: true, task, logs });
});

app.post('/api/tasks/:id/cancel', (req, res) => {
    const result = backgroundTaskManager.cancelTask(req.params.id);
    res.json(result);
});

app.post('/api/tasks/start-shorts-job', (req, res) => {
    try {
        const { query, count = 50, maxDuration = 60 } = req.body;
        const workerScript = path.join(BASE_DIR, 'workers', 'batch_shorts_downloader.js');
        const todayDir = getTodayOutputDir();
        const shortsDir = path.join(todayDir, 'shorts_50');
        if (!fs.existsSync(shortsDir)) fs.mkdirSync(shortsDir, { recursive: true });

        const task = backgroundTaskManager.createTask({
            title: `Tải ${count} video Short/Reel (<${maxDuration}s): ${query || 'Khoa học vũ trụ'}`,
            type: 'download_shorts',
            scriptPath: workerScript,
            args: [query || 'ytsearch100:khoa hoc vu tru shorts #shorts', String(count), String(maxDuration), shortsDir],
            workDir: shortsDir,
            metadata: { totalCount: count, maxDuration, shortsDir }
        });

        console.log('🚀 [TASK_ENGINE] Khởi chạy tiến trình ngầm:', task.id, task.title);

        res.json({
            success: true,
            message: `Đã khởi chạy tiến trình ngầm ${task.id}! Bạn có thể tiếp tục làm việc khác mà không cần đợi.`,
            task: {
                id: task.id,
                title: task.title,
                status: task.status,
                shortsDir
            }
        });
    } catch (err) {
        console.error('❌ [start-shorts-job] Lỗi:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/tasks/start-task', (req, res) => {
    try {
        const { title, command, scriptPath, args = [], workDir, metadata = {}, type = 'generic_worker', totalItems } = req.body;
        if (!title) return res.status(400).json({ success: false, error: 'Thiếu tiêu đề tác vụ (title).' });

        let finalWorkDir = workDir ? resolvePath(workDir) : getTodayOutputDir();
        if (!fs.existsSync(finalWorkDir)) fs.mkdirSync(finalWorkDir, { recursive: true });

        let resolvedScriptPath = null;
        let finalArgs = Array.isArray(args) ? args : [];

        if (scriptPath) {
            resolvedScriptPath = resolvePath(scriptPath);
            if (!fs.existsSync(resolvedScriptPath)) {
                return res.status(400).json({ success: false, error: `Không tìm thấy file script: ${scriptPath}` });
            }
            const ext = path.extname(resolvedScriptPath).toLowerCase();
            if (ext !== '.js' && ext !== '.py') {
                return res.status(400).json({ success: false, error: 'Chỉ hỗ trợ chạy ngầm file script .js hoặc .py an toàn.' });
            }
        } else if (command) {
            const parsed = parseSafeCommand(command);
            if (!parsed) {
                return res.status(400).json({ success: false, error: 'Lệnh không nằm trong schema an toàn, không được phép chạy ngầm.' });
            }
        } else {
            return res.status(400).json({ success: false, error: 'Cần cung cấp scriptPath hoặc command an toàn để chạy ngầm.' });
        }

        const taskMeta = { ...metadata };
        if (totalItems) taskMeta.totalCount = Number(totalItems);

        const task = backgroundTaskManager.createTask({
            title,
            type,
            scriptPath: resolvedScriptPath,
            command,
            args: finalArgs,
            workDir: finalWorkDir,
            metadata: taskMeta
        });

        console.log(`🚀 [TASK_ENGINE] Khởi chạy tiến trình ngầm tổng quát [${task.id}]: ${task.title}`);

        res.json({
            success: true,
            message: `Đã khởi chạy tiến trình ngầm [${task.id}] thành công! Bạn có thể tiếp tục làm việc khác mà không cần đợi.`,
            task: {
                id: task.id,
                title: task.title,
                status: task.status,
                workDir: finalWorkDir,
                logFile: task.logFile
            }
        });
    } catch (err) {
        console.error('❌ [start-task] Lỗi:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/tasks/manage-task', (req, res) => {
    try {
        const { action = 'list', taskId } = req.body;
        if (action === 'list') {
            const tasks = backgroundTaskManager.listTasks();
            const active = backgroundTaskManager.getActiveTasks();
            return res.json({ success: true, tasks, activeCount: active.length });
        }
        if (!taskId) return res.status(400).json({ success: false, error: 'Thiếu taskId để thực hiện hành động ' + action });

        if (action === 'status') {
            const task = backgroundTaskManager.getTask(taskId);
            if (!task) return res.status(404).json({ success: false, error: `Không tìm thấy task ${taskId}` });
            return res.json({ success: true, task });
        }
        if (action === 'logs') {
            const logs = backgroundTaskManager.getTaskLogs(taskId, 60);
            return res.json({ success: true, taskId, logs });
        }
        if (action === 'cancel' || action === 'stop' || action === 'kill') {
            const result = backgroundTaskManager.cancelTask(taskId);
            return res.json(result);
        }
        return res.status(400).json({ success: false, error: `Hành động ${action} không hợp lệ. Chỉ chấp nhận: list, status, logs, cancel.` });
    } catch (err) {
        console.error('❌ [manage-task] Lỗi:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/download-video', async (req, res) => {
    let { url, urls, batchUrls, outputFileName } = req.body;
    let targetInput = url || urls || batchUrls;
    if (!targetInput) return res.status(400).json({ success: false, error: 'Thiếu đường dẫn URL video hoặc danh sách URL cần tải.' });

    const workDir = getTodayOutputDir();
    if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true });

    // File cookies Facebook nếu có
    const fbCookiePath = path.join(BASE_DIR, 'memory', 'cookies', 'facebook.com.txt');
    const hasFbCookie = fs.existsSync(fbCookiePath);

    const args = ['--no-warnings', '--no-playlist', '--concurrent-fragments', '5', '-S', 'res:720,ext:mp4:m4a'];
    if (hasFbCookie) {
        args.push('--cookies', fbCookiePath);
    }

    // Đặt template tên file xuất
    if (outputFileName && !Array.isArray(targetInput)) {
        const safeName = path.basename(outputFileName);
        args.push('-o', path.join(workDir, safeName));
    } else {
        args.push('-o', path.join(workDir, '%(title).60s_%(id)s.%(ext)s'));
    }

    // Ghi nhận các file hiện có trước khi tải
    const existingFiles = new Set(fs.readdirSync(workDir).filter(f => f.endsWith('.mp4') || f.endsWith('.mkv') || f.endsWith('.webm')));

    // Kiểm tra đầu vào: Là tệp danh sách link (.txt) hay danh sách mảng / chuỗi URL
    if (typeof targetInput === 'string' && (targetInput.endsWith('.txt') || targetInput.includes('reel_list.txt')) && fs.existsSync(targetInput.trim())) {
        args.push('-a', targetInput.trim());
        console.log('🎬 [DOWNLOAD_VIDEO] Tải hàng loạt từ tệp danh sách:', targetInput.trim());
    } else {
        let urlList = [];
        if (Array.isArray(targetInput)) {
            urlList = targetInput;
        } else if (typeof targetInput === 'string') {
            urlList = targetInput.split(/[\r\n,]+/).map(u => u.trim()).filter(Boolean);
        }

        // Làm sạch URL (bỏ query rác mibextid)
        urlList = urlList.map(u => u.replace(/[?&]mibextid=[^&]+/i, '').replace(/[?&]rdid=[^&]+/i, '').trim()).filter(Boolean);
        if (urlList.length === 0) {
            return res.status(400).json({ success: false, error: 'Không tìm thấy URL hợp lệ để tải.' });
        }

        console.log(`🎬 [DOWNLOAD_VIDEO] Đang tải ${urlList.length} video...`);
        args.push(...urlList);
    }

    const child = spawn('yt-dlp', args, { cwd: workDir, shell: false, windowsHide: true });
    let stdout = '', stderr = '';
    let responded = false;

    // Bộ đếm Timeout an toàn (180 giây) chống treo tiến trình
    const downloadTimeout = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) {}
        if (!responded) {
            responded = true;
            console.warn('⚠️ [DOWNLOAD_VIDEO] Quá thời gian tải video (Timeout 180s).');
            return res.json({ success: false, error: 'Quá thời gian tải video (Timeout 180s).' });
        }
    }, 180000);

    child.stdout.on('data', d => stdout += d.toString());
    child.stderr.on('data', d => stderr += d.toString());

    child.on('error', (err) => {
        clearTimeout(downloadTimeout);
        if (!responded) {
            responded = true;
            console.error('❌ [DOWNLOAD_VIDEO] Lỗi tiến trình yt-dlp:', err.message);
            return res.json({ success: false, error: 'Không thể khởi chạy yt-dlp: ' + err.message });
        }
    });

    child.on('close', code => {
        clearTimeout(downloadTimeout);
        if (responded) return;
        responded = true;
        const outText = stdout + (stderr ? '\n' + stderr : '');
        // Quét tất cả file mới sinh ra
        const currentFiles = fs.readdirSync(workDir).filter(f => f.endsWith('.mp4') || f.endsWith('.mkv') || f.endsWith('.webm'));
        let newFiles = currentFiles.filter(f => !existingFiles.has(f)).map(f => ({
            name: f,
            path: path.join(workDir, f),
            size: fs.statSync(path.join(workDir, f)).size,
            mtime: fs.statSync(path.join(workDir, f)).mtimeMs
        })).sort((a, b) => b.mtime - a.mtime);

        // Nếu file đã được tải trước đó (code 0) hoặc yt-dlp báo đã tồn tại, lấy file sẵn có mới nhất
        if (newFiles.length === 0 && code === 0 && currentFiles.length > 0) {
            const existingMatch = currentFiles.map(f => ({
                name: f,
                path: path.join(workDir, f),
                size: fs.statSync(path.join(workDir, f)).size,
                mtime: fs.statSync(path.join(workDir, f)).mtimeMs
            })).sort((a, b) => b.mtime - a.mtime)[0];
            if (existingMatch) {
                newFiles = [existingMatch];
            }
        }

        if (newFiles.length > 0 || code === 0) {
            console.log(`✅ [DOWNLOAD_VIDEO] Hoàn thành tải: ${newFiles.length} file mới.`);

            return res.json({
                success: true,
                message: `Đã tải thành công ${newFiles.length} video về: ${workDir}`,
                downloadedCount: newFiles.length,
                files: newFiles,
                file: newFiles[0] || null,
                output: outText.slice(-400)
            });
        } else {
            console.warn('❌ [DOWNLOAD_VIDEO] Tải thất bại:', outText.slice(-300));
            return res.json({
                success: false,
                error: 'Lỗi tải video từ yt-dlp: ' + (stderr || stdout).slice(-300),
                output: outText
            });
        }
    });
});

app.get('/api/cookie-vault', (req, res) => {
    try {
        const vault = cookieVault.getVault();
        const summary = Object.keys(vault).map(d => ({
            domain: d,
            status: vault[d].status || 'valid',
            count: vault[d].count || (vault[d].cookies ? vault[d].cookies.length : 0),
            updatedAt: vault[d].updatedAt,
            sampleKeys: vault[d].sampleKeys || []
        }));
        res.json({ success: true, vault: summary, totalDomains: summary.length });
    } catch(e) {
        res.json({ success: false, error: e.message });
    }
});

app.post('/api/save-cookie', (req, res) => {
    const { domainOrUrl, cookies, status } = req.body;
    if (!domainOrUrl || !cookies) {
        return res.json({ success: false, error: 'Thiếu domainOrUrl hoặc cookies' });
    }
    const result = cookieVault.storeCookies(domainOrUrl, cookies, status || 'valid');
    res.json(result);
});

app.post('/api/check-cookie-status', (req, res) => {
    const { urlOrDomain } = req.body;
    if (!urlOrDomain) return res.json({ success: false, error: 'Thiếu urlOrDomain' });
    const entry = cookieVault.getCookiesForUrl(urlOrDomain);
    const domain = cookieVault.getRootDomain(urlOrDomain);
    res.json({
        success: true,
        domain: domain,
        hasCookie: !!entry,
        status: entry ? entry.status : 'missing',
        count: entry ? entry.count : 0,
        updatedAt: entry ? entry.updatedAt : null
    });
});

app.post('/api/request-credentials', (req, res) => {
    const { domain, service, reason } = req.body || {};
    const targetDomain = domain || service;
    if (!targetDomain) {
        return res.json({ success: false, error: 'Thiếu domain hoặc service' });
    }
    const entry = cookieVault.getCookiesForUrl(targetDomain);
    if (entry && entry.status === 'valid') {
        return res.json({
            success: true,
            status: 'AVAILABLE',
            hasCredentials: true,
            message: `Đã có sẵn cookie/thông tin xác thực cho [${targetDomain}] trong CookieVault.`
        });
    }

    const reqId = `cred_req_${Date.now()}`;
    const approvalData = {
        id: reqId,
        type: 'CREDENTIAL_REQUEST',
        domain: targetDomain,
        service: service || targetDomain,
        reason: reason || `Tác nhân AI cần cookie hoặc tài khoản để thao tác trên ${targetDomain}`,
        status: 'PENDING_USER_INPUT',
        createdAt: new Date().toISOString()
    };

    if (globalEventStream && typeof globalEventStream.emit === 'function') {
        globalEventStream.emit({
            type: 'WAITING_CREDENTIALS',
            taskId: reqId,
            data: approvalData
        });
    }

    res.json({
        success: true,
        status: 'WAITING_CREDENTIALS',
        hasCredentials: false,
        requestId: reqId,
        message: `Tác nhân AI đã chính thức ghi nhận thiếu thông tin xác thực cho [${targetDomain}] và đã gửi yêu cầu cấp quyền tới người dùng (Lý do: ${approvalData.reason}).`
    });
});

app.post('/api/open-browser-login', (req, res) => {
    const { targetUrl } = req.body;
    const chromePath = getInstalledBrowserPath();
    if (!chromePath) {
        return res.json({ success: false, error: 'Không tìm thấy Google Chrome hoặc Edge.' });
    }

    let startUrl = targetUrl || 'https://facebook.com';
    try {
        const parsed = new URL(startUrl);
        if (!['http:', 'https:'].includes(parsed.protocol) || !isUrlSafe(startUrl)) {
            return res.json({ success: false, error: 'URL đăng nhập không hợp lệ hoặc bị chặn vì lý do bảo mật.' });
        }
        startUrl = parsed.toString();
    } catch (e) {
        return res.json({ success: false, error: 'URL đăng nhập không hợp lệ.' });
    }

    // Không nối URL vào shell; mỗi tham số được truyền riêng qua spawn.
    const child = spawn(chromePath, [`--user-data-dir=${CHROME_PROFILE_DIR}`, startUrl], {
        shell: false,
        windowsHide: false,
        detached: true,
        stdio: 'ignore'
    });
    child.on('error', (err) => {
        console.error(`❌ [open-browser-login] Lỗi khởi chạy Chrome: ${err.message}`);
    });
    child.unref();

    res.json({
        success: true,
        message: `Đã mở trình duyệt Chrome cho phiên đăng nhập: ${startUrl}.`,
        profileDir: path.basename(CHROME_PROFILE_DIR)
    });
});

// =========================================================================

// Code Execution Sandbox — Chạy JS an toàn trong VM với resource limits
// SECURITY: Thực thi code trong tiến trình con cô lập (thay vì vm module không an toàn)
app.post('/api/run-code', (req, res) => {
    try {
        const { code, language = 'javascript', timeout = 30000, __attachment } = req.body;
        if (!code) return res.json({ success: false, error: 'Thiếu code cần thực thi' });
        const safeTimeout = Math.min(Math.max(parseInt(timeout, 10) || 30000, 1000), 60000);
        const MAX_OUTPUT_CHARS = 512 * 1024;
        const startMs = Date.now();
        const normLang = String(language || 'javascript').toLowerCase().trim();

        // Auto-stage attached file into sandbox_workspace so relative filenames resolve with zero impedance
        if (__attachment) {
            stageFileIntoSandbox(__attachment, BASE_DIR);
        }

        // 🐍 PYTHON SANDBOX EXECUTION (Isolated cwd in output/sandbox_workspace — zero root pollution!)
        if (normLang === 'python' || normLang === 'py') {
            const tempDir = path.join(BASE_DIR, 'output', 'sandbox_scripts');
            const sandboxCwd = path.join(BASE_DIR, 'output', 'sandbox_workspace');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            if (!fs.existsSync(sandboxCwd)) fs.mkdirSync(sandboxCwd, { recursive: true });
            const scriptFile = path.join(tempDir, `py_sandbox_${Date.now()}_${Math.random().toString(36).substr(2, 6)}.py`);
            const sslBootstrap = [
                'import sys, os',
                `proj_dir = r"${BASE_DIR}"`,
                'if proj_dir not in sys.path: sys.path.insert(0, proj_dir)',
                'try:',
                '    import certifi as _certifi',
                '    _ca = _certifi.where()',
                '    if _ca and os.path.exists(_ca):',
                '        os.environ.setdefault("SSL_CERT_FILE", _ca)',
                '        os.environ.setdefault("REQUESTS_CA_BUNDLE", _ca)',
                'except Exception:',
                '    pass'
            ].join('\n') + '\n';
            const preloadedCode = sslBootstrap + code;
            fs.writeFileSync(scriptFile, preloadedCode, 'utf8');

            const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
            const child = spawn(pyCmd, [scriptFile], {
                cwd: sandboxCwd,
                timeout: safeTimeout,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: { ...process.env, PYTHONPATH: BASE_DIR, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
            });

            let stdout = '', stderr = '';
            child.stdout.on('data', d => {
                if (stdout.length < MAX_OUTPUT_CHARS) stdout += d.toString().slice(0, MAX_OUTPUT_CHARS - stdout.length);
            });
            child.stderr.on('data', d => {
                if (stderr.length < MAX_OUTPUT_CHARS) stderr += d.toString().slice(0, MAX_OUTPUT_CHARS - stderr.length);
            });

            const killTimer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch(e) {}
            }, safeTimeout + 1000);

            let responded = false;
            const cleanup = () => {
                try { if (fs.existsSync(scriptFile)) fs.unlinkSync(scriptFile); } catch(e) {}
            };

            child.on('error', (err) => {
                clearTimeout(killTimer);
                cleanup();
                if (!responded) {
                    responded = true;
                    res.json({ success: false, error: 'Python spawn error: ' + err.message, logs: [], executionTimeMs: Date.now() - startMs, language: 'python' });
                }
            });

            child.on('close', (exitCode) => {
                clearTimeout(killTimer);
                cleanup();
                if (responded) return;
                responded = true;
                const executionTimeMs = Date.now() - startMs;
                res.json({
                    success: exitCode === 0,
                    output: stdout || '',
                    error: stderr || (exitCode !== 0 ? `Python exited with code ${exitCode}` : ''),
                    logs: stdout ? stdout.split('\n').filter(Boolean) : [],
                    exitCode,
                    executionTimeMs,
                    language: 'python'
                });
            });
            return;
        }

        if (normLang !== 'javascript' && normLang !== 'js') {
            return res.json({ success: false, error: `Ngôn ngữ [${language}] chưa được hỗ trợ. Chỉ hỗ trợ Python và JavaScript.` });
        }

        const workerPath = path.join(BASE_DIR, 'workers', 'sandbox.js');

        const child = spawn('node', [workerPath], {
            cwd: BASE_DIR,
            timeout: safeTimeout,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { NODE_OPTIONS: '--max-old-space-size=64' }
        });

        let stdout = '', stderr = '';
        child.stdout.on('data', d => { stdout += d.toString(); });
        child.stderr.on('data', d => { stderr += d.toString(); });

        child.stdin.write(JSON.stringify({ code, timeout: safeTimeout }));
        child.stdin.end();

        const killTimer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch(e) {}
        }, safeTimeout + 1000);

        let codeResponded = false;
        child.on('error', (err) => {
            clearTimeout(killTimer);
            if (!codeResponded) {
                codeResponded = true;
                res.json({
                    success: false,
                    error: 'Sandbox spawn error: ' + err.message,
                    logs: [],
                    executionTimeMs: Date.now() - startMs,
                    language
                });
            }
        });

        child.on('close', (exitCode) => {
            clearTimeout(killTimer);
            if (codeResponded) return;
            codeResponded = true;
            const executionTimeMs = Date.now() - startMs;
            try {
                const result = JSON.parse(stdout);
                res.json({ ...result, executionTimeMs, language });
            } catch (e) {
                res.json({
                    success: false,
                    error: stderr || ('Worker exited with code ' + exitCode),
                    logs: stdout ? [stdout] : [],
                    executionTimeMs,
                    language
                });
            }
        });

        child.on('error', (err) => {
            clearTimeout(killTimer);
            res.json({ success: false, error: 'Lỗi khởi tạo sandbox worker: ' + err.message });
        });
    } catch (err) {
        res.json({ success: false, error: 'Lỗi sandbox: ' + err.message });
    }
});
}

module.exports = { registerTaskRoutes };
