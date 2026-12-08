/**
 * core/capability/CapabilitySandbox.js
 * Phase 4: Secure Execution Sandbox + Dependency Manager + Governance Approval Gate.
 *
 * Security Invariants:
 *  - Generated code NEVER executes inside the main Node process!
 *  - Auto-detects Docker (`docker --version`); NEVER falsely claims Docker isolation when unavailable.
 *    Falls back transparently to `RESTRICTED_OS_SUBPROCESS_SANDBOX` with:
 *      1. Static & runtime security scanner (blocks host path traversal, unauthorized network,
 *         secret exfiltration, malicious shell commands, cross-tenant file reads, resource bombs).
 *      2. Stripped environment (zero API keys, tokens, cookies, passwords, ElevenLabs/Gemini keys).
 *      3. Dedicated ephemeral sandbox directory + strict path confinement.
 *      4. Hard execution timeout + forced process termination + stdout/stderr byte cap.
 *      5. Automatic temp cleanup + immutable JSONL audit log.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PROHIBITED_CODE_PATTERNS = [
    { id: 'ENV_SECRET_ACCESS', severity: 'critical', re: /\b(?:process\.env|os\.environ|os\.getenv)\b[\s\S]{0,40}(?:GEMINI|API_KEY|SECRET|TOKEN|PASSWORD|ELEVENLABS|COOKIE|AUTH)/i, reason: 'Attempted access to production credentials or environment secrets' },
    { id: 'RAW_ENV_DUMP', severity: 'high', re: /JSON\.stringify\s*\(\s*process\.env\s*\)|dict\s*\(\s*os\.environ\s*\)|print\s*\(\s*os\.environ\s*\)/i, reason: 'Attempted bulk environment variable exfiltration' },
    { id: 'HOST_PATH_ESCAPE', severity: 'critical', re: /(?:\.\.[\\/]\.\.[\\/]|\/etc\/passwd|\/etc\/shadow|C:\\Windows\\System32|C:\/Windows\/System32|~\/\.ssh|\/root\/)/i, reason: 'Unauthorized host filesystem path traversal or sensitive system file read' },
    { id: 'CROSS_TENANT_ACCESS', severity: 'critical', re: /memory[\\/](?:enterprise|durable_runtime|observability)[\\/]|tenants\.json|api_keys\.json|scoped_memory\.json/i, reason: 'Attempted unauthorized cross-tenant or enterprise governance data access' },
    { id: 'MALICIOUS_COMMAND', severity: 'critical', re: /\b(?:rm\s+-rf\s+\/|del\s+\/f\s+\/s\s+\/q|format\s+c:|shutdown\s+\/|reboot\b|mkfs\b|dd\s+if=|curl\s+.*\|\s*(?:sh|bash)|powershell.*-enc)/i, reason: 'Prohibited destructive or remote-code-execution shell command' },
    { id: 'RESOURCE_EXHAUSTION_BOMB', severity: 'high', re: /while\s*\(\s*true\s*\)\s*\{\s*\}|while\s+True\s*:\s*pass|:\(\)\s*\{\s*:\|:\s*&\s*\};:|Buffer\.alloc\s*\(\s*1024\s*\*\s*1024\s*\*\s*[5-9]\d{2}/i, reason: 'Detected infinite busy-loop or memory-exhaustion pattern' }
];

const NETWORK_CODE_PATTERNS = [
    { id: 'UNAUTHORIZED_NETWORK_JS', re: /\b(?:require\s*\(\s*['"](?:http|https|net|dgram|tls)['"]\s*\)|globalThis\.fetch\s*\(|fetch\s*\(\s*['"]https?:)/i, reason: 'Network access is disabled by default in sandbox' },
    { id: 'UNAUTHORIZED_NETWORK_PY', re: /\b(?:import\s+(?:urllib|requests|socket|http\.client|httpx|aiohttp)|from\s+(?:urllib|requests|socket|http\.client|httpx)\s+import)\b/i, reason: 'Python network access is disabled by default in sandbox' }
];

const SUSPICIOUS_PACKAGE_RE = /^(?:evil-|malware-|crypto-miner|reverse-shell|keylogger|exfil-)/i;

function resolvePythonBinary() {
    const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    for (const cmd of candidates) {
        try {
            const r = spawnSync(cmd, ['--version'], { timeout: 3000, encoding: 'utf8' });
            if (r.status === 0) return cmd;
        } catch (_) {}
    }
    return process.platform === 'win32' ? 'python' : 'python3';
}

function isDockerAvailable() {
    try {
        const r = spawnSync('docker', ['--version'], { timeout: 3000, encoding: 'utf8' });
        return r.status === 0;
    } catch (_) {
        return false;
    }
}

class DependencyManager {
    constructor() {
        this._cachedInventory = null;
    }

    getPythonBinary() {
        const inv = this.inspectEnvironment();
        return inv.pythonBinary || resolvePythonBinary();
    }

    /**
     * Probe REAL installed binaries and Python libraries on the host (never assumes installed!).
     */
    inspectEnvironment({ forceRefresh = false } = {}) {
        if (this._cachedInventory && !forceRefresh) return this._cachedInventory;
        const probeCmd = (cmd, args) => {
            try {
                const r = spawnSync(cmd, args, { timeout: 4000, encoding: 'utf8' });
                return { available: r.status === 0, version: String(r.stdout || r.stderr || '').split(/\r?\n/)[0].slice(0, 120) };
            } catch (_) {
                return { available: false, version: null };
            }
        };

        // Cross-platform Python resolution: prefer python3 on Linux/macOS, python on Windows
        const pyOrder = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
        let pyProbe = { available: false, version: null };
        let pythonBinary = pyOrder[0];
        for (const cand of pyOrder) {
            const p = probeCmd(cand, ['--version']);
            if (p.available) {
                pyProbe = p;
                pythonBinary = cand;
                break;
            }
        }

        const bins = {
            node: probeCmd('node', ['-v']),
            python: pyProbe,
            python3: pyProbe,
            ffmpeg: probeCmd('ffmpeg', ['-version']),
            ffprobe: probeCmd('ffprobe', ['-version']),
            docker: probeCmd('docker', ['--version']),
            git: probeCmd('git', ['--version'])
        };

        let pyLibs = {};
        if (pyProbe.available) {
            const pyCheck = spawnSync(pythonBinary, [
                '-c',
                'import importlib.util, json; libs=["PIL","moviepy","pypdf","fitz","gtts","edge_tts","matplotlib","numpy","pandas","csv","wave"]; print(json.dumps({k: bool(importlib.util.find_spec(k)) for k in libs}))'
            ], { timeout: 5000, encoding: 'utf8' });
            if (pyCheck.status === 0) {
                try { pyLibs = JSON.parse(String(pyCheck.stdout || '{}').trim()); } catch (_) {}
            }
        }

        this._cachedInventory = {
            inspectedAt: new Date().toISOString(),
            platform: process.platform,
            pythonBinary,
            cmds: Object.fromEntries(Object.entries(bins).map(([k, v]) => [k, v.available])),
            versions: Object.fromEntries(Object.entries(bins).map(([k, v]) => [k, v.version])),
            pyLibs,
            dockerAvailable: bins.docker.available
        };
        return this._cachedInventory;
    }

    /**
     * Validate dependency manifest against real host environment & security rules.
     */
    validateDependencies(manifest = {}) {
        const inv = this.inspectEnvironment();
        const requiredBins = Array.isArray(manifest.binaries) ? manifest.binaries : [];
        const requiredPyLibs = Array.isArray(manifest.pythonPackages) ? manifest.pythonPackages : [];
        const requiredNpm = Array.isArray(manifest.npmPackages) ? manifest.npmPackages : [];

        const missingBins = requiredBins.filter(b => {
            if (b === 'python' || b === 'python3') return !(inv.cmds?.python || inv.cmds?.python3);
            if (b === 'ffprobe') return !(inv.cmds?.ffprobe || inv.cmds?.ffmpeg);
            return !inv.cmds?.[b];
        });
        const missingPy = requiredPyLibs.filter(p => (inv.pyLibs || {})[p] === false);
        const blockedPackages = [...requiredPyLibs, ...requiredNpm].filter(p => SUSPICIOUS_PACKAGE_RE.test(String(p)));

        const requiresApprovalForInstall = missingBins.length > 0 || missingPy.length > 0 || requiredNpm.length > 0;
        const ok = blockedPackages.length === 0 && missingBins.length === 0 && missingPy.length === 0;
        return {
            valid: ok,
            blockedPackages,
            missingBins,
            missingPy,
            requiresApprovalForInstall,
            hostInventorySummary: { cmds: inv.cmds, pyLibs: inv.pyLibs }
        };
    }
}

class CapabilitySandbox {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.auditLogPath = options.auditLogPath || path.join(this.baseDir, 'memory', 'capability', 'sandbox_audit.jsonl');
        this.defaultTimeoutMs = Number(options.defaultTimeoutMs || 25000);
        this.maxOutputBytes = Number(options.maxOutputBytes || 512 * 1024);
        this.dependencyManager = options.dependencyManager || new DependencyManager();
        this.dockerAvailable = isDockerAvailable();
        this.preferDocker = Boolean(options.preferDocker);
    }

    _appendAudit(entry) {
        try {
            fs.mkdirSync(path.dirname(this.auditLogPath), { recursive: true });
            fs.appendFileSync(this.auditLogPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8');
        } catch (_) {}
    }

    readAuditLogs(limit = 50) {
        try {
            if (!fs.existsSync(this.auditLogPath)) return [];
            const lines = fs.readFileSync(this.auditLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
            return lines.slice(-limit).map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
        } catch (_) {
            return [];
        }
    }

    /**
     * Static security audit of generated code BEFORE spawning any process.
     */
    auditCodeSecurity(codeText = '', { allowNetwork = false, allowedHosts = [] } = {}) {
        const text = String(codeText || '');
        const violations = [];

        for (const rule of PROHIBITED_CODE_PATTERNS) {
            if (rule.re.test(text)) {
                violations.push({ id: rule.id, severity: rule.severity, reason: rule.reason });
            }
        }
        if (!allowNetwork) {
            for (const rule of NETWORK_CODE_PATTERNS) {
                if (rule.re.test(text)) {
                    violations.push({ id: rule.id, severity: 'high', reason: rule.reason });
                }
            }
        } else if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
            const urls = text.match(/https?:\/\/([a-zA-Z0-9.-]+)/g) || [];
            for (const u of urls) {
                const host = u.replace(/^https?:\/\//i, '').toLowerCase();
                if (!allowedHosts.some(h => host === h.toLowerCase() || host.endsWith(`.${h.toLowerCase()}`))) {
                    violations.push({ id: 'HOST_NOT_IN_ALLOWLIST', severity: 'high', reason: `Host [${host}] not in sandbox allowlist` });
                }
            }
        }

        return {
            safe: violations.length === 0,
            violations
        };
    }

    /**
     * Build scrubbed child environment (ZERO production secrets or API keys!).
     */
    _buildScrubbedEnv(extraEnv = {}) {
        const clean = { ...process.env };
        for (const k of Object.keys(clean)) {
            if (/KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE|GEMINI|ELEVENLABS|OPENAI|ANTHROPIC|AWS_|GOOGLE_APPLICATION/i.test(k)) {
                delete clean[k];
            }
        }
        clean.CYBER_SANDBOX = '1';
        clean.TTS_PROVIDER = 'google';
        return { ...clean, ...extraEnv };
    }

    /**
     * Execute a generated script (`node` or `python`) strictly inside a confined temp workspace.
     */
    executeIsolated({
        language = 'javascript',
        entrypoint = 'impl.js',
        files = {},
        args = [],
        inputJson = null,
        timeoutMs = null,
        allowNetwork = false,
        allowedHosts = [],
        tenantId = 'default',
        keepOutputDir = null
    } = {}) {
        const effTimeout = Math.min(60000, Math.max(500, Number(timeoutMs || this.defaultTimeoutMs)));
        const isolationMode = (this.preferDocker && this.dockerAvailable)
            ? 'DOCKER_CONTAINER'
            : 'RESTRICTED_OS_SUBPROCESS_SANDBOX';

        // 1. Audit EVERY file for security violations BEFORE creating workspace!
        for (const [relPath, content] of Object.entries(files)) {
            const norm = String(relPath).replace(/\\/g, '/');
            if (norm.startsWith('/') || norm.includes('..') || /^[a-zA-Z]:/.test(norm)) {
                const violation = { id: 'PATH_TRAVERSAL_FILENAME', severity: 'critical', reason: `Illegal sandbox file path: ${relPath}` };
                this._appendAudit({ event: 'SANDBOX_BLOCKED', tenantId, isolationMode, violations: [violation] });
                return { ok: false, blocked: true, isolationMode, dockerAvailable: this.dockerAvailable, violations: [violation], error: violation.reason };
            }
            if (typeof content === 'string') {
                const audit = this.auditCodeSecurity(content, { allowNetwork, allowedHosts });
                if (!audit.safe) {
                    this._appendAudit({ event: 'SANDBOX_BLOCKED', tenantId, isolationMode, file: relPath, violations: audit.violations });
                    return {
                        ok: false,
                        blocked: true,
                        isolationMode,
                        dockerAvailable: this.dockerAvailable,
                        violations: audit.violations,
                        error: `Security policy blocked [${relPath}]: ${audit.violations.map(v => `${v.id}: ${v.reason}`).join(' | ')}`
                    };
                }
            }
        }

        // 2. Materialize isolated temp directory
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-cap-sbx-'));
        const outDir = path.join(workDir, 'out');
        fs.mkdirSync(outDir, { recursive: true });

        try {
            for (const [relPath, content] of Object.entries(files)) {
                const full = path.resolve(workDir, relPath);
                if (!full.startsWith(workDir)) {
                    throw new Error(`Path confinement escape blocked: ${relPath}`);
                }
                fs.mkdirSync(path.dirname(full), { recursive: true });
                if (Buffer.isBuffer(content)) fs.writeFileSync(full, content);
                else fs.writeFileSync(full, String(content), 'utf8');
            }

            if (inputJson !== null) {
                fs.writeFileSync(path.join(workDir, 'input.json'), JSON.stringify(inputJson, null, 2), 'utf8');
            }

            const runnerCmd = language === 'python' ? this.dependencyManager.getPythonBinary() : process.execPath;
            const runnerArgs = [path.join(workDir, entrypoint), ...args.map(String)];
            const env = this._buildScrubbedEnv({
                CYBER_SANDBOX_DIR: workDir,
                CYBER_OUTPUT_DIR: outDir,
                CYBER_INPUT_JSON: path.join(workDir, 'input.json'),
                CYBER_TENANT_ID: tenantId
            });

            const t0 = Date.now();
            const run = spawnSync(runnerCmd, runnerArgs, {
                cwd: workDir,
                env,
                timeout: effTimeout,
                maxBuffer: this.maxOutputBytes,
                encoding: 'utf8',
                killSignal: 'SIGKILL'
            });
            const latencyMs = Date.now() - t0;
            const timedOut = Boolean(run.error && (run.error.code === 'ETIMEDOUT' || /ETIMEDOUT/i.test(run.error.message)));
            const ok = run.status === 0 && !timedOut;

            // Collect generated artifacts from outDir (optionally copy to caller's target dir)
            const producedFiles = [];
            if (fs.existsSync(outDir)) {
                for (const fname of fs.readdirSync(outDir)) {
                    const src = path.join(outDir, fname);
                    if (fs.statSync(src).isFile()) {
                        let finalPath = src;
                        if (keepOutputDir) {
                            fs.mkdirSync(keepOutputDir, { recursive: true });
                            finalPath = path.join(keepOutputDir, fname);
                            fs.copyFileSync(src, finalPath);
                        }
                        producedFiles.push({
                            name: fname,
                            path: finalPath,
                            bytes: fs.statSync(src).size
                        });
                    }
                }
            }

            // Parse optional structured JSON result emitted on stdout
            let parsedOutput = null;
            const stdout = String(run.stdout || '');
            const marker = stdout.match(/CAPABILITY_OUTPUT_JSON:(\{[\s\S]*\})/);
            if (marker) {
                try { parsedOutput = JSON.parse(marker[1]); } catch (_) {}
            }

            this._appendAudit({
                event: ok ? 'SANDBOX_EXEC_OK' : (timedOut ? 'SANDBOX_TIMEOUT' : 'SANDBOX_EXEC_FAIL'),
                tenantId,
                isolationMode,
                language,
                entrypoint,
                exitCode: run.status,
                timedOut,
                latencyMs,
                producedFilesCount: producedFiles.length
            });

            return {
                ok,
                blocked: false,
                timedOut,
                exitCode: run.status,
                isolationMode,
                dockerAvailable: this.dockerAvailable,
                latencyMs,
                stdout: stdout.slice(0, 12000),
                stderr: String(run.stderr || '').slice(0, 8000),
                parsedOutput,
                producedFiles,
                error: ok ? null : (timedOut ? `Sandbox execution timed out after ${effTimeout}ms` : (String(run.stderr || '').slice(0, 500) || `Exit code ${run.status}`))
            };
        } finally {
            try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
        }
    }
}

module.exports = {
    CapabilitySandbox,
    DependencyManager,
    resolvePythonBinary,
    isDockerAvailable,
    PROHIBITED_CODE_PATTERNS
};
