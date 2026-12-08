/**
 * services/server_context.js
 * Shared runtime singletons, path guards, safe command helpers, Stealth browser helpers,
 * and Orchestrator factory for all modular routes.
 */

const util = require('util');
const { exec, spawn, execSync, execFile } = require('child_process');
const execFileAsync = util.promisify(execFile);
const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const os = require('os');
const dns = require('dns').promises;
const net = require('net');
const vm = require('vm');
const { createPathGuard } = require('../utils/pathSafety');
const { AsyncMutex } = require('../utils/mutex');
const { RateLimiter } = require('../utils/rateLimiter');
const { globalEventStream } = require('../agents/AgentEventStream');
const { compactAccessibilityTree, executeBrowserActions, extractContextualText } = require('../utils/browserActions');
const { UniversalSocialScraper } = require('../utils/UniversalSocialScraper');
const {
    unifiedWebSearch,
    searchDuckDuckGoFree,
    searchWikipediaFree,
    searchOpenAlexFree,
    searchSemanticScholarFree,
    searchClinicalTrialsFree,
    searchArxivFree,
    searchDoiMetadataFree,
    searchOpenReviewFree,
    searchMetMuseumFree,
    searchWhitneyMuseumFree,
    searchSmithsonianFree,
    searchGithubIssuesFree,
    searchLyricsFree,
    searchWorldBankFree,
    searchUsgsNasFree,
    isAcademicQuery,
    isClinicalQuery,
    decodeBingRedirectUrl
} = require('./search_adapter');

const BASE_DIR = path.resolve(__dirname, '..');
const PORT = process.env.PORT || 3000;
const experiencesMutex = new AsyncMutex();
const rateLimiter = new RateLimiter();
const universalSocialScraper = new UniversalSocialScraper();
const activeDaemons = new Map();

// Đường dẫn gốc chứa mã nguồn của AI Agent
// BASE_DIR initialized above
// Thư mục trí nhớ dài hạn (nằm tại thư mục chính của dự án để tiện theo dõi)
const MEMORY_DIR = path.join(BASE_DIR, 'memory');
const RESEARCH_DIR = path.join(MEMORY_DIR, 'research');
const EXPERIENCES_FILE = path.join(MEMORY_DIR, 'experiences.json');
const EXPERIENCES_MD = path.join(MEMORY_DIR, 'EXPERIENCES.md');

// Khởi tạo Persistent Cookie Vault (Lưu trữ và tái sử dụng cookie vĩnh viễn)
const { CookieVault } = require('../agents/CookieVault');
const { BackgroundTaskManager } = require('../agents/BackgroundTaskManager');
const backgroundTaskManager = new BackgroundTaskManager(BASE_DIR);
const cookieVault = new CookieVault(BASE_DIR);

// Thư mục gốc trên Desktop chuyên chứa toàn bộ sản phẩm do AI Agent tạo ra
const GEMINI_OUTPUT_DIR = path.resolve(
    process.env.OUTPUT_DIR || (process.platform === 'win32' ? 'C:\\Users\\Nam\\Desktop\\gemini' : path.join(BASE_DIR, 'output', 'gemini'))
);

// ==========================================
// PATH SAFETY GUARD — Chống Path Traversal Attack
// ==========================================
// Khởi tạo sau khi có BASE_DIR, GEMINI_OUTPUT_DIR, MEMORY_DIR
let _isSafePath = null; // lazy init sau khi MEMORY_DIR defined

function assertSafePath(resolvedPath, res) {
    if (!_isSafePath) {
        _isSafePath = createPathGuard([BASE_DIR, GEMINI_OUTPUT_DIR, MEMORY_DIR]);
    }
    if (!resolvedPath) return true;
    if (!_isSafePath(resolvedPath)) {
        if (res) res.json({ 
            success: false, 
            error: `🚫 Path bị từ chối: Đường dẫn nằm ngoài vùng an toàn cho phép.` 
        });
        return false;
    }
    return true;
}

// Hàm lấy thư mục theo ngày/tháng/năm: C:\Users\Nam\Desktop\gemini\YYYY-MM-DD
function getTodayOutputDir() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const dateFolderName = `${year}-${month}-${day}`; // 2026-10-15
    const fullDateDir = path.join(GEMINI_OUTPUT_DIR, dateFolderName);
    if (!fs.existsSync(fullDateDir)) {
        fs.mkdirSync(fullDateDir, { recursive: true });
    }
    return fullDateDir;
}

// Khởi tạo các thư mục cần thiết
if (!fs.existsSync(GEMINI_OUTPUT_DIR)) fs.mkdirSync(GEMINI_OUTPUT_DIR, { recursive: true });
if (!fs.existsSync(MEMORY_DIR)) fs.mkdirSync(MEMORY_DIR, { recursive: true });
if (!fs.existsSync(RESEARCH_DIR)) fs.mkdirSync(RESEARCH_DIR, { recursive: true });
if (!fs.existsSync(EXPERIENCES_FILE)) {
    fs.writeFileSync(EXPERIENCES_FILE, JSON.stringify([], null, 2), 'utf8');
}
if (!fs.existsSync(EXPERIENCES_MD)) {
    fs.writeFileSync(EXPERIENCES_MD, '# 🧠 KHO TRI THỨC & BÀI HỌC KINH NGHIỆM CỦA CYBER AGENT\n\nDanh sách các bài học, giải pháp và kinh nghiệm tự học tích lũy qua thời gian:\n\n---\n', 'utf8');
}

function hasPathTraversal(targetPath) {
    if (typeof targetPath !== 'string') return false;
    const normalized = targetPath.trim().replace(/\\/g, '/');
    return normalized.split('/').some(segment => segment === '..');
}

function rejectPathTraversal(targetPath, res) {
    if (!hasPathTraversal(targetPath)) return false;
    if (res) {
        res.json({
            success: false,
            error: '🚫 Path bị từ chối: không cho phép thành phần .. trong đường dẫn.'
        });
    }
    return true;
}

// Hàm chuẩn hóa đường dẫn thông minh:
// - Nếu là file kinh nghiệm, học tập, nghiên cứu trong memory -> giữ nguyên tại thư mục chính C:\Users\Nam\Desktop\AI agent\memory\
// - Mọi file sản phẩm tạo ra khác -> tự động trỏ vào C:\Users\Nam\Desktop\gemini\YYYY-MM-DD\
function resolvePath(targetPath, isWriting = false) {
    if (!targetPath) return isWriting ? getTodayOutputDir() : BASE_DIR;

    // Loại bỏ dấu ngoặc kép, nháy đơn hoặc backticks bao quanh nếu có
    let cleanPath = targetPath.trim().replace(/^[`'"]+|[`'"]+$/g, '');
    const normalized = cleanPath.replace(/\\/g, '/');

    // 1. Nếu là file kinh nghiệm, học tập, nghiên cứu trong memory
    if (normalized.startsWith('memory/') || normalized.startsWith('./memory/') || normalized === 'memory') {
        return path.resolve(BASE_DIR, cleanPath);
    }

    // 1b. Nếu là thư mục output cục bộ của dự án
    if (normalized.startsWith('output/') || normalized.startsWith('./output/')) {
        return path.resolve(BASE_DIR, cleanPath);
    }

    // 2. Nếu là đường dẫn tuyệt đối
    if (path.isAbsolute(cleanPath)) {
        const OUTPUT_DIR_LOCAL = path.join(BASE_DIR, 'output');
        // Giữ nguyên các đường dẫn trong memory/ và output/ cục bộ của dự án; các sản phẩm khác chuyển sang gemini/YYYY-MM-DD
        if (isWriting && cleanPath.startsWith(BASE_DIR) && !cleanPath.startsWith(MEMORY_DIR) && !cleanPath.startsWith(OUTPUT_DIR_LOCAL)) {
            const rel = path.relative(BASE_DIR, cleanPath);
            return path.resolve(getTodayOutputDir(), rel);
        }
        return path.resolve(cleanPath);
    }

    // 3. Nếu là đường dẫn tương đối khi ghi file (ví dụ "index.html", "game.html", "app.js")
    if (isWriting) {
        return path.resolve(getTodayOutputDir(), cleanPath);
    }

    // 4. Khi đọc hoặc xem trước file (isWriting = false)
    const inTodayDir = path.resolve(getTodayOutputDir(), cleanPath);
    if (fs.existsSync(inTodayDir)) return inTodayDir;

    const inGeminiDir = path.resolve(GEMINI_OUTPUT_DIR, cleanPath);
    if (fs.existsSync(inGeminiDir)) return inGeminiDir;

    // Quét tìm trong tất cả các thư mục ngày (YYYY-MM-DD) bên trong GEMINI_OUTPUT_DIR
    try {
        if (fs.existsSync(GEMINI_OUTPUT_DIR)) {
            const dateDirs = fs.readdirSync(GEMINI_OUTPUT_DIR).sort().reverse();
            for (const d of dateDirs) {
                const candidate = path.resolve(GEMINI_OUTPUT_DIR, d, cleanPath);
                if (fs.existsSync(candidate)) return candidate;
            }
        }
    } catch(e) {}

    const inSandboxDir = path.resolve(BASE_DIR, 'output', 'sandbox_workspace', cleanPath);
    if (fs.existsSync(inSandboxDir)) return inSandboxDir;

    const inSandboxBase = path.resolve(BASE_DIR, 'output', 'sandbox_workspace', path.basename(cleanPath));
    if (fs.existsSync(inSandboxBase)) return inSandboxBase;

    const inArtifactsDir = path.resolve(BASE_DIR, 'output', 'artifacts', path.basename(cleanPath));
    if (fs.existsSync(inArtifactsDir)) return inArtifactsDir;

    const inBaseDir = path.resolve(BASE_DIR, cleanPath);
    if (fs.existsSync(inBaseDir)) return inBaseDir;

    return inTodayDir;
}

// ==========================================
// 1. FILE SYSTEM & CODEBASE ENGINE
// (Surgical Diff, Syntax Check, Snapshot & Rollback, Codebase Map, Daemons)
// ==========================================

const SNAPSHOTS_DIR = path.join(BASE_DIR, '.snapshots');
const SNAPSHOT_NAME_PATTERN = /^\d+_[A-Za-z0-9._-]+$/;
if (!fs.existsSync(SNAPSHOTS_DIR)) fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });

// Tự động tạo bản sao lưu Snapshot trước khi sửa file
function createSnapshot(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const stat = fs.statSync(filePath);
        if (stat.isDirectory()) return null;

        const timestamp = Date.now();
        const baseName = path.basename(filePath);
        const snapshotFile = `${timestamp}_${baseName}`;
        const dest = path.join(SNAPSHOTS_DIR, snapshotFile);

        fs.copyFileSync(filePath, dest);

        // Giữ tối đa 50 snapshots gần nhất, xóa snapshot cũ
        const all = fs.readdirSync(SNAPSHOTS_DIR).sort();
        if (all.length > 50) {
            for (let i = 0; i < all.length - 50; i++) {
                try { fs.unlinkSync(path.join(SNAPSHOTS_DIR, all[i])); } catch (e) {}
            }
        }

        return {
            snapshotId: snapshotFile,
            originalPath: filePath,
            timestamp: new Date(timestamp).toLocaleString('vi-VN')
        };
    } catch (e) {
        console.warn('Không thể tạo snapshot:', e.message);
        return null;
    }
}

// Bộ kiểm tra cú pháp nhanh Pre-flight Syntax Validator
function validateFileSyntax(filePath, content) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.json') {
        try {
            JSON.parse(content);
            return { valid: true };
        } catch (e) {
            return { valid: false, error: `Lỗi cú pháp JSON: ${e.message}` };
        }
    }
    if (ext === '.js' || ext === '.mjs') {
        try {
            new vm.Script(content, { filename: path.basename(filePath) });
            return { valid: true };
        } catch (e) {
            return { valid: false, error: `Lỗi cú pháp JavaScript (${e.name}): ${e.message}` };
        }
    }
    return { valid: true };
}

function escapeHtmlServer(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isUrlSafe(urlString) {
    try {
        const parsed = new URL(urlString);
        const hostname = parsed.hostname.toLowerCase();
        const blocked = [
            /^localhost$/i,
            /^127\.\d+\.\d+\.\d+$/,
            /^10\.\d+\.\d+\.\d+$/,
            /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/,
            /^192\.168\.\d+\.\d+$/,
            /^169\.254\.\d+\.\d+$/,
            /^0\.0\.0\.0$/,
            /^\[?::1\]?$/,
            /^\[?fe80:/i,
            /^\[?fc00:/i,
            /^\[?fd/i,
        ];
        if (blocked.some(p => p.test(hostname))) return false;
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        return true;
    } catch(e) { return false; }
}

// Parse thành executable + argv; không bao giờ chuyển chuỗi người dùng vào shell.
function parseSafeCommand(command) {
    if (typeof command !== "string" || !command.trim() || command.length > 2000) return null;
    const value = command.trim();
    // Chặn newline, null byte, backticks, subshell $(...), và các shell binary
    if (/[\r\n\0`]|\$\([\s\S]*?\)|\b(?:cmd\.exe|powershell(?:\.exe)?|pwsh(?:\.exe)?|sh\b|bash\b)/i.test(value)) return null;

    const parts = value.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
    if (!parts || parts.length === 0) return null;
    const args = parts.map(part => part.replace(/^(["'])|(["'])$/g, ""));
    const executable = args.shift().toLowerCase();
    // Nếu không phải yt-dlp, cấm tuyệt đối các toán tử nối lệnh shell
    if (executable !== "yt-dlp" && executable !== "yt-dlp.exe") {
        if (/[&|<>$;`]/.test(value)) return null;
    }
    const scriptArg = args[0] || '';
    const safePathOrRelative = input => {
        if (typeof input !== 'string' || !input || input.length > 500) return false;
        if (input.includes('..') || /[;&|`$<>]/.test(input) || /[\r\n\0]/.test(input)) return false;
        if (path.isAbsolute(input)) {
            const normalized = path.normalize(input).toLowerCase();
            return normalized.startsWith('c:\\users\\nam\\desktop') ||
                   normalized.startsWith('c:\\users\\nam\\.gemini') ||
                   normalized.startsWith('c:\\users\\nam\\appdata\\local\\temp');
        }
        return /^[\w./\\:= -]+$/.test(input);
    };

    if (executable === 'node') {
        // Cho phép: node -v hoặc node --version
        if (args.length === 1 && /^(--version|-v)$/i.test(scriptArg)) {
            return { file: process.execPath, args, display: value };
        }
        // Cho phép: node -c script.js (syntax check an toàn)
        if (scriptArg === '-c' && args[1] && /^[-\w./\\:]+\.js$/i.test(args[1]) && safePathOrRelative(args[1])) {
            return { file: process.execPath, args, display: value };
        }
        if (/^[-\w./\\:]+\.js$/i.test(scriptArg)) {
            if (!safePathOrRelative(scriptArg)) return null;
            const extraArgs = args.slice(1);
            if (!extraArgs.every(arg => safePathOrRelative(arg))) return null;
            return { file: process.execPath, args, display: value };
        }
    }
    if (executable === 'python' || executable === 'python3' || executable === 'py') {
        // Cho phép: python -v, python -V hoặc python --version
        if (args.length === 1 && /^(--version|-v|-V)$/i.test(scriptArg)) {
            return { file: executable === 'py' ? 'py' : executable, args, display: value };
        }
        // Cho phép: python -c "<code>" (inline code execution cho phân tích dữ liệu, toán học, zip, excel)
        if (scriptArg === '-c' && args[1] && typeof args[1] === 'string' && !args[1].includes('\0')) {
            return { file: executable === 'py' ? 'py' : executable, args, display: value };
        }
        // Cho phép: python -m py_compile script.py (syntax check an toàn)
        if (scriptArg === '-m' && args[1] === 'py_compile' && args[2] && /^[-\w./\\:]+\.py$/i.test(args[2]) && safePathOrRelative(args[2])) {
            return { file: executable === 'py' ? 'py' : executable, args, display: value };
        }
        // Cho phép: python -u script.py [args...]
        if (scriptArg === '-u' && args[1] && /^[-\w./\\:]+\.py$/i.test(args[1]) && safePathOrRelative(args[1])) {
            const extraArgs = args.slice(2);
            if (!extraArgs.every(arg => safePathOrRelative(arg))) return null;
            return { file: executable === 'py' ? 'py' : executable, args, display: value };
        }
        if (/^[-\w./\\:]+\.py$/i.test(scriptArg)) {
            if (!safePathOrRelative(scriptArg)) return null;
            const extraArgs = args.slice(1);
            if (!extraArgs.every(arg => safePathOrRelative(arg))) return null;
            return { file: executable === 'py' ? 'py' : executable, args, display: value };
        }
    }
    if (executable === 'pip' || executable === 'pip3') {
        if (args.length === 1 && /^(--version|-v|-V|list)$/i.test(scriptArg)) {
            return { file: executable, args, display: value };
        }
    }
    if (executable === 'yt-dlp' || executable === 'yt-dlp.exe') {
        const safeYtArg = a => typeof a === 'string' && a.length <= 1000 && !/[\r\n\0`]/.test(a);
        if (args.every(safeYtArg)) {
            return { file: 'yt-dlp', args, display: value };
        }
    }
    if (executable === 'npm' && /^(start|test|ls|outdated|audit)$/.test(scriptArg)) {
        return { file: process.platform === 'win32' ? 'npm.cmd' : 'npm', args, display: value };
    }
    if (executable === 'npm' && scriptArg === 'run' && /^[\w:-]+$/.test(args[1] || '')) {
        return { file: process.platform === 'win32' ? 'npm.cmd' : 'npm', args, display: value };
    }
    if (executable === 'git' && /^(status|log|diff|branch|remote)$/.test(scriptArg) &&
        args.slice(1).every(arg => /^[\w./\\:-]+$/.test(arg))) {
        return { file: 'git', args, display: value };
    }
    const safeRelative = (input) => safePathOrRelative(input);
    if ((executable === 'dir' || executable === 'ls') && args.every(safeRelative)) {
        return { file: process.platform === 'win32' ? 'cmd.exe' : 'ls', args: process.platform === 'win32' ? ['/c', 'dir', ...args] : args, display: value };
    }
    if ((executable === 'type' || executable === 'cat') && args.length === 1 && safeRelative(args[0])) {
        return { file: process.platform === 'win32' ? 'cmd.exe' : 'cat', args: process.platform === 'win32' ? ['/c', 'type', ...args] : args, display: value };
    }
    return null;
}

function runSafeCommand(command, cwd, callback) {
    const parsed = parseSafeCommand(command);
    if (!parsed) return callback(new Error('Command không nằm trong schema an toàn'), '', '');
    const resolvedFile = (process.platform !== 'win32' && parsed.file === 'python') ? 'python3' : parsed.file;
    const child = spawn(resolvedFile, parsed.args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            ...process.env,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8'
        }
    });
    let stdout = '', stderr = '';
    const maxOutput = 2 * 1024 * 1024;
    child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (stdout.length > maxOutput) child.kill();
    });
    child.stderr.on('data', chunk => {
        stderr += chunk.toString();
        if (stderr.length > maxOutput) child.kill();
    });
    const timer = setTimeout(() => child.kill(), 60000);
    child.once('error', err => { clearTimeout(timer); callback(err, stdout, stderr); });
    child.once('close', code => {
        clearTimeout(timer);
        callback(code === 0 ? null : Object.assign(new Error(`Exit code ${code}`), { code }), stdout, stderr);
    });
}

const puppeteerCore = require('puppeteer-core');
const { addExtra } = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const puppeteer = addExtra(puppeteerCore);
puppeteer.use(StealthPlugin());

const CHROME_PROFILE_DIR = path.join(BASE_DIR, 'chrome_profile');
function getScreenshotsDir() {
    const dir = path.join(getTodayOutputDir(), 'screenshots');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    try {
        const files = fs.readdirSync(dir);
        if (files.length > 25) {
            const cutoff = Date.now() - 30 * 60 * 1000;
            for (const f of files) {
                if (f.startsWith('screen_') && f.endsWith('.jpg')) {
                    const fp = path.join(dir, f);
                    const s = fs.statSync(fp);
                    if (s.mtimeMs < cutoff) fs.unlinkSync(fp);
                }
            }
        }
    } catch (e) {}
    return dir;
}

if (!fs.existsSync(CHROME_PROFILE_DIR)) fs.mkdirSync(CHROME_PROFILE_DIR, { recursive: true });

function cleanChromeProfileLock(dir) {
    if (!dir || !fs.existsSync(dir)) return;
    const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
    for (const file of lockFiles) {
        const p = path.join(dir, file);
        try {
            if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch (e) {}
    }
}
cleanChromeProfileLock(CHROME_PROFILE_DIR);

function createIsolatedChromeProfile() {
    const profDir = path.join(os.tmpdir(), `puppeteer_prof_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
    try { fs.mkdirSync(profDir, { recursive: true }); } catch (e) {}
    return profDir;
}

function cleanupIsolatedChromeProfile(dir) {
    if (!dir) return;
    try {
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {}
}


// Phân giải Cookie từ chuỗi văn bản (chuẩn Netscape .txt hoặc mảng JSON)
function parseNetscapeOrJsonCookies(rawText, targetUrl) {
    return cookieVault.parseCookies(rawText, cookieVault.getRootDomain(targetUrl));
}

// Hàm tiêm Cookie tự động vào Page trước khi truy cập
async function autoInjectCookies(page, targetUrl, explicitCookieFile = null, explicitCookies = null) {
    try {
        const rootDomain = cookieVault.getRootDomain(targetUrl);

        // 1. Nếu có explicitCookies truyền trực tiếp qua tham số API
        if (explicitCookies && typeof explicitCookies === 'string') {
            const parsed = cookieVault.parseCookies(explicitCookies, rootDomain);
            if (parsed.length > 0) {
                await page.setCookie(...parsed);
                cookieVault.storeCookies(targetUrl, parsed, 'valid');
                console.log(`🍪 [Stealth Browser] Đã nạp và lưu ${parsed.length} cookie từ chuỗi tham số cho ${targetUrl}`);
                return { loaded: true, count: parsed.length, source: 'explicit_param' };
            }
        }

        // 2. Nếu có explicitCookieFile được truyền qua tham số API
        if (explicitCookieFile) {
            const resolvedPath = resolvePath(explicitCookieFile, false);
            if (fs.existsSync(resolvedPath)) {
                const raw = fs.readFileSync(resolvedPath, 'utf8');
                const parsed = cookieVault.parseCookies(raw, rootDomain);
                if (parsed.length > 0) {
                    await page.setCookie(...parsed);
                    cookieVault.storeCookies(targetUrl, parsed, 'valid');
                    console.log(`🍪 [Stealth Browser] Đã nạp và lưu ${parsed.length} cookie từ file ${path.basename(resolvedPath)} cho ${targetUrl}`);
                    return { loaded: true, count: parsed.length, source: 'explicit_file' };
                }
            }
        }

        // 3. Tự động kiểm tra CookieVault dài hạn (Persistent Cookie Vault)
        const vaultEntry = cookieVault.getCookiesForUrl(targetUrl);
        if (vaultEntry && vaultEntry.cookies && vaultEntry.cookies.length > 0) {
            await page.setCookie(...vaultEntry.cookies);
            console.log(`🍪 [Stealth Browser] Đã nạp ${vaultEntry.cookies.length} cookie từ Kho CookieVault vĩnh viễn cho [${vaultEntry.domain}] (Status: ${vaultEntry.status})`);
            return { loaded: true, count: vaultEntry.cookies.length, source: 'cookie_vault', status: vaultEntry.status };
        }

        // 4. Fallback tìm file cookies.txt trong thư mục làm việc ngày hôm nay hoặc thư mục dự án
        const candidatePaths = [
            path.join(getTodayOutputDir(), 'cookies.txt'),
            path.join(getTodayOutputDir(), 'facebook_cookies.txt'),
            path.join(BASE_DIR, 'cookies.txt')
        ];

        for (const cPath of candidatePaths) {
            if (fs.existsSync(cPath)) {
                const raw = fs.readFileSync(cPath, 'utf8');
                const parsed = cookieVault.parseCookies(raw, rootDomain);
                if (parsed.length > 0) {
                    await page.setCookie(...parsed);
                    cookieVault.storeCookies(targetUrl, parsed, 'valid');
                    console.log(`🍪 [Stealth Browser] Đã tự động nạp & đồng bộ ${parsed.length} cookie từ ${path.basename(cPath)} vào Vault cho ${targetUrl}`);
                    return { loaded: true, count: parsed.length, source: path.basename(cPath) };
                }
            }
        }
    } catch(err) {
        console.warn('🍪 [Stealth Browser] Lỗi nạp cookie tự động:', err.message);
    }
    return { loaded: false, count: 0 };
}

// Tự động tìm đường dẫn Google Chrome hoặc Edge trên máy tính
function getInstalledBrowserPath() {
    const candidatePaths = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    for (const p of candidatePaths) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

// Khởi tạo trang web ngụy trang người thật cao cấp (Stealth Evasion)
async function setupStealthPage(page) {
    // 1. Viewport máy tính để bàn chuẩn
    await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });

    // 2. Thiết lập User-Agent của Chrome thật trên Windows
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
}

// Shared Reusable Headless Search Browser Singleton + Persistent Disk Query Cache (v8.0 Real $0 Web Search)
let _sharedSearchBrowser = null;
let _sharedSearchProfile = null;
const _searchBrowserMutex = new AsyncMutex();
const _webSearchCache = new Map();
const WEB_SEARCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h TTL across consensus trajectories & repeated queries
const WEB_SEARCH_CACHE_FILE = path.join(MEMORY_DIR, 'web_search_cache.json');
let _searchCacheSaveTimer = null;

function _loadWebSearchCacheFromDisk() {
    try {
        if (!fs.existsSync(WEB_SEARCH_CACHE_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(WEB_SEARCH_CACHE_FILE, 'utf8'));
        const now = Date.now();
        if (raw && typeof raw === 'object') {
            for (const [k, entry] of Object.entries(raw)) {
                if (entry && Array.isArray(entry.items) && entry.items.length > 0 && (now - (entry.ts || 0)) < WEB_SEARCH_CACHE_TTL_MS) {
                    _webSearchCache.set(k, entry);
                }
            }
        }
    } catch (e) {}
}

function _scheduleWebSearchCachePersist() {
    if (_searchCacheSaveTimer) return;
    _searchCacheSaveTimer = setTimeout(() => {
        _searchCacheSaveTimer = null;
        try {
            if (!fs.existsSync(MEMORY_DIR)) fs.mkdirSync(MEMORY_DIR, { recursive: true });
            const obj = {};
            const now = Date.now();
            for (const [k, v] of _webSearchCache.entries()) {
                if (v && (now - (v.ts || 0)) < WEB_SEARCH_CACHE_TTL_MS) {
                    obj[k] = v;
                }
            }
            fs.writeFileSync(WEB_SEARCH_CACHE_FILE, JSON.stringify(obj), 'utf8');
        } catch (e) {}
    }, 1500);
    if (_searchCacheSaveTimer && typeof _searchCacheSaveTimer.unref === 'function') {
        _searchCacheSaveTimer.unref();
    }
}

_loadWebSearchCacheFromDisk();

function isSearchBrowserAlive(b) {
    if (!b) return false;
    if (typeof b.isConnected === 'function') return b.isConnected();
    return Boolean(b.connected);
}

async function getSharedSearchBrowser() {
    if (isSearchBrowserAlive(_sharedSearchBrowser)) {
        return _sharedSearchBrowser;
    }
    return await _searchBrowserMutex.lock(async () => {
        if (isSearchBrowserAlive(_sharedSearchBrowser)) {
            return _sharedSearchBrowser;
        }
        const chromePath = getInstalledBrowserPath();
        if (!chromePath) return null;
        if (_sharedSearchProfile) {
            cleanupIsolatedChromeProfile(_sharedSearchProfile);
            _sharedSearchProfile = null;
        }
        _sharedSearchProfile = createIsolatedChromeProfile();
        _sharedSearchBrowser = await puppeteer.launch({
            executablePath: chromePath,
            headless: 'new',
            ignoreHTTPSErrors: true,
            userDataDir: _sharedSearchProfile,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-blink-features=AutomationControlled',
                '--disable-gpu',
                '--disable-dev-shm-usage',
                '--ignore-certificate-errors',
                '--lang=en-US,en'
            ]
        });
        _sharedSearchBrowser.on('disconnected', () => {
            _sharedSearchBrowser = null;
            if (_sharedSearchProfile) {
                cleanupIsolatedChromeProfile(_sharedSearchProfile);
                _sharedSearchProfile = null;
            }
        });
        return _sharedSearchBrowser;
    });
}

process.once('exit', () => {
    try {
        if (_sharedSearchBrowser) _sharedSearchBrowser.close().catch(() => {});
    } catch (e) {}
    if (_sharedSearchProfile) cleanupIsolatedChromeProfile(_sharedSearchProfile);
});

// Universal $0 Real Web Search Engine using Shared Headless Chrome (DuckDuckGo JS -> Bing JS fallback)
// Never bypasses CAPTCHAs: if an anti-bot challenge appears, fails cleanly to the next engine.
async function executeStealthDuckDuckGoSearch(query, limit = 6) {
    let browser = null;
    try {
        browser = await getSharedSearchBrowser();
        if (!browser) return [];
    } catch (launchErr) {
        console.warn('⚠️ [WebSearch Browser] Chrome launch error:', launchErr.message);
        return [];
    }

    const extractFromPage = async (engineName, targetUrl, waitSelector, extractorFn) => {
        let page = null;
        try {
            page = await browser.newPage();
            await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
            await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
            await page.setRequestInterception(true);
            page.on('request', (req) => {
                const rType = req.resourceType();
                if (rType === 'image' || rType === 'media' || rType === 'font' || rType === 'stylesheet') {
                    req.abort().catch(() => {});
                } else {
                    req.continue().catch(() => {});
                }
            });

            await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
            try {
                await page.waitForSelector(waitSelector, { timeout: 6000 });
            } catch (e) {
                // Allow a brief render settle if selector matched slowly
                await new Promise(r => setTimeout(r, 800));
            }

            // Anti-bot / CAPTCHA check: if gated, abort cleanly without attempting bypass
            const challengeDetected = await page.evaluate(() => {
                const txt = (document.body?.innerText || '').toLowerCase();
                return /unusual traffic|verify you are human|complete the captcha|are you a robot|bots use duckduckgo/i.test(txt);
            }).catch(() => false);
            if (challengeDetected) {
                console.warn(`🛡️ [WebSearch Browser] ${engineName} returned an anti-bot page; switching cleanly.`);
                return [];
            }

            const rawItems = await page.evaluate(extractorFn, limit);
            return Array.isArray(rawItems) ? rawItems : [];
        } catch (err) {
            console.warn(`⚠️ [WebSearch Browser] ${engineName} error: ${err.message}`);
            return [];
        } finally {
            if (page) {
                try { await page.close(); } catch (e) {}
            }
        }
    };

    // Engine 1: Normal DuckDuckGo web results (clean organic URLs + full snippets, zero CAPTCHA)
    const ddgItems = await extractFromPage(
        'DuckDuckGo',
        `https://duckduckgo.com/?q=${encodeURIComponent(query)}&ia=web`,
        'article[data-testid="result"]',
        (maxItems) => {
            const out = [];
            const cards = document.querySelectorAll('article[data-testid="result"]');
            for (const card of cards) {
                if (out.length >= maxItems) break;
                const link = card.querySelector('a[data-testid="result-title-a"]') || card.querySelector('h2 a');
                const snip = card.querySelector('[data-result="snippet"]') || card.querySelector('[data-testid="result-snippet"]');
                const href = link?.href || '';
                const title = (link?.textContent || '').replace(/\s+/g, ' ').trim();
                const snippet = (snip?.textContent || '').replace(/\s+/g, ' ').trim();
                if (href && /^https?:\/\//i.test(href) && !/duckduckgo\.com\/y\.js/i.test(href) && title) {
                    out.push({ title, url: href, snippet: snippet.slice(0, 450) });
                }
            }
            return out;
        }
    );
    if (ddgItems.length > 0) {
        return ddgItems.map(item => ({ ...item, source: 'DuckDuckGo' }));
    }

    // Engine 2: Bing Web Search fallback (decodes bing.com/ck/a redirect URLs to clean target URLs)
    const bingItems = await extractFromPage(
        'Bing',
        `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en&cc=US`,
        'li.b_algo h2 a',
        (maxItems) => {
            const out = [];
            const cards = document.querySelectorAll('li.b_algo');
            for (const card of cards) {
                if (out.length >= maxItems) break;
                const link = card.querySelector('h2 a');
                const snip = card.querySelector('.b_caption p') || card.querySelector('p');
                const href = link?.href || '';
                const title = (link?.textContent || '').replace(/\s+/g, ' ').trim();
                const snippet = (snip?.textContent || '').replace(/\s+/g, ' ').trim();
                if (href && /^https?:\/\//i.test(href) && title) {
                    out.push({ title, url: href, snippet: snippet.slice(0, 450) });
                }
            }
            return out;
        }
    );
    if (bingItems.length > 0) {
        const stopTokens = new Set(['that', 'this', 'with', 'from', 'what', 'which', 'where', 'when', 'were', 'have', 'been', 'into', 'about', 'after', 'before', 'their', 'there', 'site']);
        const queryTokens = String(query || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 4 && !stopTokens.has(t));
        const relevantBing = queryTokens.length >= 2
            ? bingItems.filter(it => {
                const hay = `${it.title} ${decodeBingRedirectUrl(it.url)} ${it.snippet}`.toLowerCase();
                return queryTokens.some(t => hay.includes(t));
            })
            : bingItems;
        if (relevantBing.length > 0) {
            return relevantBing.map(item => ({
                ...item,
                url: decodeBingRedirectUrl(item.url),
                source: 'Bing'
            }));
        }
    }

    return [];
}

// Hàm chuẩn hóa HTML & trích xuất liên kết việc làm / tài liệu chuyên sâu + ảnh nội dung
function extractContentAndJobLinks(rawHtml, baseUrl) {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml);
    const title = titleMatch ? titleMatch[1].trim() : baseUrl;

    // Preserve Schema.org JSON-LD blocks before <script> tags are stripped later
    let jsonLdMetaHeader = '';
    try {
        const { extractJsonLdSummary } = require('./web_reader');
        jsonLdMetaHeader = extractJsonLdSummary(rawHtml);
    } catch (_) {}

    // 0. Trích xuất Academic Repository <meta name="citation_*"> tags (citation_pdf_url, citation_doi, citation_title, citation_author)
    // để DSpace/EPrints/OJS/HAL repositories luôn lộ link tải PDF trực tiếp ở đầu kết quả trước khi cắt 45KB.
    const metaFields = [];
    const seenMetaKeys = new Set();
    const metaTagRe = /<meta\b([^>]*)>/gi;
    let mTag;
    while ((mTag = metaTagRe.exec(String(rawHtml || ''))) !== null) {
        const attrs = mTag[1];
        const getAttr = (k) => {
            const m = attrs.match(new RegExp(`\\b${k}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
            return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
        };
        const mName = (getAttr('name') || getAttr('property')).toLowerCase();
        const mContent = getAttr('content');
        if (!mContent) continue;
        if (/^(?:citation_pdf_url|citation_doi|citation_title|citation_author|citation_publication_date)$/i.test(mName)) {
            const label = mName === 'citation_pdf_url' ? 'PDF URL'
                : mName === 'citation_doi' ? 'DOI'
                : mName === 'citation_title' ? 'Title'
                : mName === 'citation_author' ? 'Author'
                : 'Publication Date';
            const dedupKey = `${label}:${mContent}`;
            if (!seenMetaKeys.has(dedupKey) && seenMetaKeys.size < 12) {
                seenMetaKeys.add(dedupKey);
                let resolvedVal = mContent;
                if (mName === 'citation_pdf_url') {
                    try { resolvedVal = new URL(mContent, baseUrl).href; } catch (e) {}
                }
                metaFields.push(`- ${label}: ${resolvedVal}`);
            }
        }
    }
    const academicMetaHeader = metaFields.length > 0
        ? `### ACADEMIC REPOSITORY METADATA:\n${metaFields.join('\n')}${metaFields.some(x => x.startsWith('- PDF URL:')) ? '\n(Tip: Call READ_URL directly on PDF URL above to extract full PDF document text.)' : ''}\n\n`
        : '';

    // 0b. Giải nén <noscript> để giữ lại ảnh fallback (nhiều trang lazy-load đặt ảnh thật trong <noscript>)
    // và chuyển các thẻ <img> nội dung sang dạng [IMAGE: alt | AbsoluteURL] trước khi gỡ tag HTML.
    const seenImgUrls = new Set();
    const htmlWithImgs = String(rawHtml || '')
        .replace(/<\/?noscript\b[^>]*>/gi, ' ')
        .replace(/<img\b([^>]*)>/gi, (full, attrs) => {
            try {
                const attrGet = (name) => {
                    const m = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
                    return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
                };
                let src = attrGet('src');
                const dataOrig = attrGet('data-original') || attrGet('data-src') || attrGet('data-lazy-src');
                if ((!src || /^data:image\//i.test(src)) && dataOrig) {
                    src = dataOrig;
                }
                if (!src || /^data:image\//i.test(src) || /^javascript:/i.test(src)) return ' ';
                if (/(?:flag|logo-small|favicon|sprite|spacer|1x1|pixel|prevbut|nextbut|navbut|arrow|button|badge|oagreen|oa_icon|\.svg(?:\?|$))/i.test(src)) return ' ';
                if (/(?:^|\/)(?:[1-5]?\d)px-/i.test(src)) return ' ';
                let absImgUrl = new URL(src, baseUrl).href;
                // Upgrade blurry Wikimedia Commons thumbnails (>=60px raster JPG/PNG) to crisp full-resolution originals
                const wmThumb = absImgUrl.match(/^(https:\/\/upload\.wikimedia\.org\/wikipedia\/(?:commons|en))\/thumb\/([0-9a-f]\/[0-9a-f]{2}\/([^/?]+\.(?:jpe?g|png|webp)))\/\d+px-[^/?]+$/i);
                if (wmThumb) {
                    absImgUrl = `${wmThumb[1]}/${wmThumb[2]}`;
                }
                if (seenImgUrls.has(absImgUrl) || seenImgUrls.size >= 30) return ' ';
                seenImgUrls.add(absImgUrl);
                const alt = attrGet('alt').replace(/\s+/g, ' ').trim();
                return ` [IMAGE${alt ? `: ${alt}` : ''} | ${absImgUrl}] `;
            } catch (e) {
                return ' ';
            }
        });

    // 1. Phân giải và chuyển đổi các thẻ liên kết <a> thành Markdown [Anchor](AbsoluteURL)
    const convertedHtml = htmlWithImgs.replace(/<a\b[^>]*?\bhref=(["'])(.*?)\1[^>]*?>([\s\S]*?)<\/a>/gi, (match, q, href, inner) => {
        try {
            const cleanInner = inner.replace(/<\/?[a-zA-Z!?][^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            const trimmedHref = (href || '').trim();
            if (!trimmedHref || trimmedHref.startsWith('#') || trimmedHref.startsWith('javascript:') || trimmedHref.startsWith('mailto:')) {
                return cleanInner;
            }
            const fullUrl = new URL(trimmedHref, baseUrl).href;
            if (!cleanInner) return ` ${fullUrl} `;
            return ` [${cleanInner}](${fullUrl}) `;
        } catch (e) {
            return inner;
        }
    });

    // 2. Làm sạch HTML thành văn bản thuần túy có cấu trúc (chỉ gỡ thẻ HTML hợp lệ </?[a-zA-Z!?]...>, KHÔNG nuốt nhầm dấu <0.1% trong bảng số liệu!)
    let cleanText = convertedHtml
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<svg[\s\S]*?<\/svg>/gi, '')
        .replace(/<nav[\s\S]*?<\/nav>/gi, '')
        .replace(/<header[\s\S]*?<\/header>/gi, '')
        .replace(/<footer[\s\S]*?<\/footer>/gi, '')
        .replace(/<\/tr>/gi, '\n')
        .replace(/<\/t[dh]>/gi, ' | ')
        .replace(/<t[dh][^>]*>/gi, '')
        .replace(/<tr[^>]*>/gi, '')
        .replace(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/gi, '\n### $1\n')
        .replace(/<p[^>]*>(.*?)<\/p>/gi, '\n$1\n')
        .replace(/<li[^>]*>(.*?)<\/li>/gi, '\n* $1')
        .replace(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/gi, '\n```\n$1\n```\n')
        .replace(/<code[^>]*>(.*?)<\/code>/gi, '`$1`')
        .replace(/<\/?[a-zA-Z!?][^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n\n')
        .trim();

    // 3. Trích xuất danh sách các liên kết bài tuyển dụng cụ thể (Deep Job Links / Client Postings)
    const deepJobLinks = [];
    const seenUrls = new Set();
    const mdLinkRegex = /\[(.*?)\]\((https?:\/\/[^\s\)]+)\)/g;
    let lMatch;
    while ((lMatch = mdLinkRegex.exec(cleanText)) !== null) {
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

    return { title, cleanText: (academicMetaHeader + cleanText + jsonLdMetaHeader).trim(), deepJobLinks };
}

// Hàm tra cứu đa nguồn Internet (Ưu tiên Tavily/Serper nếu có key trong .env -> tự động fallback bộ search miễn phí + Real Browser Web Search)
async function multiSourceWebSearch(query, limit = 6) {
    let results = [];
    if (!query) return results;

    const normalizedQueryKey = `${String(query).trim().toLowerCase()}::${limit}`;
    const cachedHit = _webSearchCache.get(normalizedQueryKey);
    if (cachedHit && (Date.now() - cachedHit.ts) < WEB_SEARCH_CACHE_TTL_MS) {
        return cachedHit.items.map(x => ({ ...x }));
    }

    // 0. Ưu tiên Tavily / Serper API nếu người dùng cấu hình TAVILY_API_KEY hoặc SERPER_API_KEY trong .env
    // v8.7 Fix: Append into results instead of early-returning so free structured domain APIs (GitHub/Met/LRCLIB/WorldBank/USGS) still enrich answers!
    let hasApiWebProvider = false;
    try {
        if (process.env.TAVILY_API_KEY || process.env.SERPER_API_KEY) {
            const apiRes = await unifiedWebSearch(query, { maxResults: limit });
            if (apiRes && apiRes.success && Array.isArray(apiRes.results) && apiRes.results.length > 0 && ['tavily', 'serper'].includes(apiRes.provider)) {
                console.log(`🔎 [SearchAdapter] Trả về ${apiRes.results.length} kết quả từ [${apiRes.provider}]`);
                apiRes.results.forEach(r => results.push({ ...r, source: apiRes.provider }));
                hasApiWebProvider = true;
            }
        }
    } catch (saErr) {
        console.warn(`⚠️ [SearchAdapter] Fallback sang bộ search miễn phí: ${saErr.message}`);
    }

    const timeoutSignal = () => AbortSignal.timeout(7000);

    // 1. Fast Parallel HTTP Search Tier: DuckDuckGo HTTP + OpenAlex + Semantic Scholar + arXiv + ClinicalTrials + Wikipedia + DDG Instant + Dev.to
    const academic = isAcademicQuery(query);
    const clinical = isClinicalQuery(query);
    await Promise.allSettled([
        // Fast HTTP DuckDuckGo Search (skip when paid Tavily/Serper already returned web hits)
        (async () => {
            if (hasApiWebProvider) return;
            try {
                const ddg = await searchDuckDuckGoFree(query, limit);
                if (ddg && Array.isArray(ddg.results)) {
                    ddg.results.forEach(item => results.push({ ...item, source: 'DuckDuckGo' }));
                }
            } catch (e) {}
        })(),
        // OpenAlex Open Academic Search ($0, zero key, 250M+ papers + DOI resolution)
        (async () => {
            if (!academic) return;
            try {
                const oa = await searchOpenAlexFree(query, 4);
                if (oa && Array.isArray(oa.results)) {
                    oa.results.forEach(item => results.push(item));
                }
            } catch (e) {}
        })(),
        // Semantic Scholar Open Graph API ($0, zero key)
        (async () => {
            if (!academic) return;
            try {
                const ss = await searchSemanticScholarFree(query, 4);
                if (ss && Array.isArray(ss.results)) {
                    ss.results.forEach(item => results.push(item));
                }
            } catch (e) {}
        })(),
        // arXiv Open Preprint API ($0, zero key)
        (async () => {
            if (!academic) return;
            try {
                const ax = await searchArxivFree(query, 3);
                if (ax && Array.isArray(ax.results)) {
                    ax.results.forEach(item => results.push(item));
                }
            } catch (e) {}
        })(),
        // ClinicalTrials.gov v2 API ($0, zero key — structured NCT IDs & enrollment data)
        (async () => {
            if (!clinical) return;
            try {
                const ct = await searchClinicalTrialsFree(query, 4);
                if (ct && Array.isArray(ct.results)) {
                    ct.results.forEach(item => results.push(item));
                }
            } catch (e) {}
        })(),
        // v8.3 Free Open-Data Structured APIs (Crossref DOI, OpenReview, Met Museum, World Bank — 100% $0, triggered only on matching domain queries)
        (async () => {
            try {
                const doiRes = await searchDoiMetadataFree(query);
                if (doiRes && Array.isArray(doiRes.results)) doiRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const orRes = await searchOpenReviewFree(query, 8);
                if (orRes && Array.isArray(orRes.results)) orRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const metRes = await searchMetMuseumFree(query, 3);
                if (metRes && Array.isArray(metRes.results)) metRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const whRes = await searchWhitneyMuseumFree(query, 3);
                if (whRes && Array.isArray(whRes.results)) whRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const siRes = await searchSmithsonianFree(query, 5);
                if (siRes && Array.isArray(siRes.results)) siRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const ghRes = await searchGithubIssuesFree(query, 4);
                if (ghRes && Array.isArray(ghRes.results)) ghRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const lyrRes = await searchLyricsFree(query, 2);
                if (lyrRes && Array.isArray(lyrRes.results)) lyrRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const wbRes = await searchWorldBankFree(query, 3);
                if (wbRes && Array.isArray(wbRes.results)) wbRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        (async () => {
            try {
                const usgsRes = await searchUsgsNasFree(query, 2);
                if (usgsRes && Array.isArray(usgsRes.results)) usgsRes.results.forEach(item => results.push(item));
            } catch (e) {}
        })(),
        // Wikipedia (reuses shared searchWikipediaFree)
        (async () => {
            try {
                const wk = await searchWikipediaFree(query, 2);
                if (wk && Array.isArray(wk.results)) {
                    wk.results.forEach(item => results.push({ ...item, source: 'Wikipedia' }));
                }
            } catch (e) {}
        })(),
        // DuckDuckGo Instant Answer
        (async () => {
            try {
                const res = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    signal: timeoutSignal()
                });
                const data = await res.json();
                if (data.AbstractURL && data.Abstract && data.Abstract.length > 20) {
                    results.push({
                        title: data.Heading || query,
                        url: data.AbstractURL,
                        snippet: data.Abstract.slice(0, 300),
                        source: 'DuckDuckGo Instant'
                    });
                }
            } catch(e) {}
        })(),
        // Dev.to (chỉ kích hoạt nếu truy vấn liên quan đến code/lập trình)
        (async () => {
            const isDevQuery = /coding|programming|javascript|python|css|html|react|vue|node|npm|docker|kubernetes|api|backend|frontend|sql/i.test(query);
            if (!isDevQuery) return;
            try {
                const res = await fetch(`https://dev.to/api/articles?per_page=4&q=${encodeURIComponent(query)}`, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    signal: timeoutSignal()
                });
                const data = await res.json();
                if (Array.isArray(data)) {
                    data.slice(0, 2).forEach(a => {
                        if (a.title && a.url) {
                            results.push({
                                title: a.title,
                                url: a.url,
                                snippet: a.description || `Tài liệu kỹ thuật về ${query}`,
                                source: 'Dev.to'
                            });
                        }
                    });
                }
            } catch(e) {}
        })()
    ]);

    // 2. Real $0 General Web Search via Shared Headless Chrome whenever HTTP tier got ZERO general web results
    // (Critical Fix v7.4: Wikipedia/OpenAlex hits MUST NOT mask missing general web results!)
    const generalWebSources = new Set(['DuckDuckGo', 'DuckDuckGo Stealth', 'Bing', 'tavily', 'serper']);
    const generalWebCount = results.filter(r => generalWebSources.has(r.source)).length;
    if (generalWebCount === 0 && typeof executeStealthDuckDuckGoSearch === 'function') {
        try {
            const browserItems = await executeStealthDuckDuckGoSearch(query, Math.max(limit || 6, 6));
            if (Array.isArray(browserItems) && browserItems.length > 0) {
                console.log(`🌐 [WebSearch Browser] Thu thập ${browserItems.length} kết quả web thực từ [${browserItems[0].source}] cho "${query.slice(0, 60)}"`);
                results.unshift(...browserItems);
            }
        } catch (sErr) {
            console.warn(`⚠️ [WebSearch Browser] Fallback error: ${sErr.message}`);
        }
    }

    // Fallback nếu không có kết quả từ mạng
    if (results.length === 0) {
        results.push({
            title: `Thông tin tổng quan về: ${query}`,
            url: `https://en.wikipedia.org/wiki/${encodeURIComponent(query.replace(/\s+/g, '_'))}`,
            snippet: `Dữ liệu nghiên cứu ngành và kiến trúc kỹ thuật liên quan đến ${query}.`,
            source: 'Local Knowledge Base'
        });
    }

    // Deduplicate by URL and guarantee balanced multi-source fusion (General Web + Academic/Clinical + Wikipedia)
    const seenUrls = new Set();
    const deduped = [];
    for (const r of results) {
        const key = String(r?.url || '').trim().toLowerCase().replace(/\/+$/, '');
        if (!key || seenUrls.has(key)) continue;
        seenUrls.add(key);
        deduped.push(r);
    }

    const effectiveLimit = Math.max(limit || 6, 9);
    const webItems = deduped.filter(r => generalWebSources.has(r.source));
    // Guarantee balanced representation across scientific/clinical APIs so one fast API (e.g. arXiv) never crowds out ClinicalTrials/OpenAlex/Semantic Scholar
    const ctItems = deduped.filter(r => r.source === 'ClinicalTrials.gov').slice(0, 2);
    const OPEN_DATA_SOURCES = ['Crossref DOI', 'OpenReview', 'Met Museum API', 'Whitney Museum', 'Smithsonian EDAN API', 'GitHub Search', 'LRCLIB Lyrics API', 'USGS NAS API v2', 'World Bank Indicator API', 'World Bank API'];
    const openDataItems = deduped.filter(r => OPEN_DATA_SOURCES.includes(r.source)).slice(0, 6);
    const oaItems = deduped.filter(r => r.source === 'OpenAlex').slice(0, 2);
    const ssItems = deduped.filter(r => r.source === 'Semantic Scholar').slice(0, 2);
    const axItems = deduped.filter(r => r.source === 'arXiv').slice(0, 1);
    const sciItems = [...openDataItems, ...ctItems, ...ssItems, ...oaItems, ...axItems].slice(0, 8);
    const sciSources = new Set(['OpenAlex', 'Semantic Scholar', 'arXiv', 'ClinicalTrials.gov', ...OPEN_DATA_SOURCES]);
    const wikiItems = deduped.filter(r => r.source === 'Wikipedia').slice(0, 2);
    const otherItems = deduped.filter(r => !generalWebSources.has(r.source) && !sciSources.has(r.source) && r.source !== 'Wikipedia');
    const webQuota = Math.max(4, effectiveLimit - sciItems.length - wikiItems.length);
    const merged = [
        ...webItems.slice(0, webQuota),
        ...sciItems,
        ...wikiItems,
        ...otherItems,
        ...webItems.slice(webQuota)
    ].slice(0, effectiveLimit);

    if (merged.length > 0 && merged[0].source !== 'Local Knowledge Base') {
        if (_webSearchCache.size >= 500) {
            const oldestKey = _webSearchCache.keys().next().value;
            if (oldestKey) _webSearchCache.delete(oldestKey);
        }
        _webSearchCache.set(normalizedQueryKey, { ts: Date.now(), items: merged });
        _scheduleWebSearchCachePersist();
    }
    return merged;
}

const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const { ToolExecutor } = require('../agents/ToolExecutor');
const { ContextCacheManager } = require('../agents/ContextCacheManager');
const { GeminiGrounding } = require('../agents/GeminiGrounding');
const { PerformanceBenchmark } = require('../agents/PerformanceBenchmark');
const { IndependentVerifier } = require('../agents/IndependentVerifier');
const { SkillLibrary } = require('../agents/SkillLibrary');
const { CheckpointManager } = require('../agents/CheckpointManager');
const { AdaptivePlanner } = require('../agents/AdaptivePlanner');
const { HarnessRegistry, HarnessOptimizer } = require('../core/harness');

// Global instances
let globalOrchestrator = null;
let globalCacheManager = null;
let globalToolExecutor = null;
let globalGrounding = null;
let globalHarnessRegistry = null;
let globalHarnessOptimizer = null;

function getOrchestrator() {
    if (!globalOrchestrator) {
        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey) {
            throw new Error('GEMINI_API_KEY not configured');
        }

        globalToolExecutor = new ToolExecutor(`http://127.0.0.1:${PORT}`);
        if (globalToolExecutor && typeof globalToolExecutor.initMCP === 'function') {
            globalToolExecutor.initMCP().catch(e => console.warn('⚠️ [MCP] Lỗi khởi tạo ngầm:', e.message));
        }

        const verifier = new IndependentVerifier(BASE_DIR);
        const skillLibrary = new SkillLibrary(BASE_DIR);
        const checkpointManager = new CheckpointManager(BASE_DIR);
        const adaptivePlanner = new AdaptivePlanner();
        const perfBenchmark = new PerformanceBenchmark();

        globalHarnessRegistry = new HarnessRegistry(BASE_DIR);
        globalHarnessOptimizer = new HarnessOptimizer({
            baseDir: BASE_DIR,
            registry: globalHarnessRegistry,
            verifier,
            skillLibrary,
            perfBenchmark
        });

        globalOrchestrator = new AgentOrchestrator(apiKey, {
            baseDir: BASE_DIR,
            maxRetries: 3,
            timeout: 600000,
            parallelLimit: 5,
            toolExecutor: globalToolExecutor,
            verifier,
            skillLibrary,
            checkpointManager,
            adaptivePlanner,
            harnessRegistry: globalHarnessRegistry,
            harnessOptimizer: globalHarnessOptimizer,
            enableAutoHarnessOptimize: true,
            useCustomAi: process.env.USE_CUSTOM_AI === 'true'
        });

        if (typeof globalHarnessOptimizer.bindOrchestrator === 'function') {
            globalHarnessOptimizer.bindOrchestrator(globalOrchestrator);
        }

        globalCacheManager = new ContextCacheManager(apiKey);
        globalGrounding = new GeminiGrounding(apiKey);

        console.log('🚀 Ultimate Multi-Agent Orchestrator + Harness² V10 Meta-Learning Engine initialized');
    }

    return {
        globalOrchestrator,
        globalCacheManager,
        globalToolExecutor,
        globalGrounding,
        globalHarnessRegistry,
        globalHarnessOptimizer
    };
}

function recoverWorkJobs() {
    try {
        if (!process.env.GEMINI_API_KEY) return [];
        const { globalOrchestrator } = getOrchestrator();
        if (globalOrchestrator?.workManager && typeof globalOrchestrator.workManager.reconcileOnBoot === 'function') {
            const recovered = globalOrchestrator.workManager.reconcileOnBoot();
            if (recovered.length > 0) {
                console.log(`🔄 [AgentWorkManager] Reconciled ${recovered.length} interrupted cognitive task(s) from prior run.`);
            }
            return recovered;
        }
    } catch (err) {
        console.warn('⚠️ [AgentWorkManager] Boot reconciliation skipped:', err.message);
    }
    return [];
}

function recoverHarnessJobs() {
    try {
        if (!process.env.GEMINI_API_KEY) return [];
        const { globalHarnessOptimizer } = getOrchestrator();
        if (globalHarnessOptimizer && typeof globalHarnessOptimizer.recoverInterruptedJobs === 'function') {
            const resumed = globalHarnessOptimizer.recoverInterruptedJobs();
            if (resumed.length > 0) {
                console.log(`🔄 [HarnessLifecycle] Resumed ${resumed.length} interrupted optimization job(s): ${resumed.join(', ')}`);
            }
            return resumed;
        }
    } catch (err) {
        console.warn('⚠️ [HarnessLifecycle] Job recovery skipped:', err.message);
    }
    return [];
}

async function shutdownHarness() {
    try {
        if (globalHarnessOptimizer && typeof globalHarnessOptimizer.shutdown === 'function') {
            return await globalHarnessOptimizer.shutdown({ timeoutMs: 4000 });
        }
    } catch (err) {
        console.warn('⚠️ [HarnessLifecycle] Shutdown warning:', err.message);
    }
    return { drained: true };
}

function resetOrchestrator() {
    globalOrchestrator = null;
    globalCacheManager = null;
    globalToolExecutor = null;
    globalGrounding = null;
    globalHarnessRegistry = null;
    globalHarnessOptimizer = null;
    console.log('🔄 V2 Orchestrator reset');
}

module.exports = {
    BASE_DIR,
    PORT,
    MEMORY_DIR,
    RESEARCH_DIR,
    EXPERIENCES_FILE,
    EXPERIENCES_MD,
    GEMINI_OUTPUT_DIR,
    SNAPSHOTS_DIR,
    SNAPSHOT_NAME_PATTERN,
    CHROME_PROFILE_DIR,
    exec,
    spawn,
    execSync,
    execFile,
    execFileAsync,
    experiencesMutex,
    rateLimiter,
    backgroundTaskManager,
    cookieVault,
    universalSocialScraper,
    globalEventStream,
    activeDaemons,
    puppeteer,
    compactAccessibilityTree,
    executeBrowserActions,
    extractContextualText,
    assertSafePath,
    getTodayOutputDir,
    hasPathTraversal,
    rejectPathTraversal,
    resolvePath,
    createSnapshot,
    validateFileSyntax,
    escapeHtmlServer,
    isUrlSafe,
    parseSafeCommand,
    runSafeCommand,
    getScreenshotsDir,
    cleanChromeProfileLock,
    createIsolatedChromeProfile,
    cleanupIsolatedChromeProfile,
    parseNetscapeOrJsonCookies,
    autoInjectCookies,
    getInstalledBrowserPath,
    setupStealthPage,
    executeStealthDuckDuckGoSearch,
    extractContentAndJobLinks,
    multiSourceWebSearch,
    PerformanceBenchmark,
    getOrchestrator,
    resetOrchestrator,
    recoverWorkJobs,
    recoverHarnessJobs,
    shutdownHarness
};
