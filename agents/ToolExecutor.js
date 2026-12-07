/**
 * 🔧 PARALLEL TOOL EXECUTOR
 *
 * Executes tools in parallel where safe, with:
 * - Dependency resolution
 * - Conflict detection
 * - Resource pooling
 * - Automatic retry
 */

const https = require('https');
const http = require('http');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { URL } = require('url');
const { MCPClientManager } = require('./MCPClientManager');

// Ưu tiên native fetch nếu có
const fetch = typeof globalThis.fetch === 'function' ? globalThis.fetch : function fetch(url, options = {}) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const client = parsedUrl.protocol === 'https:' ? https : http;

        const requestOptions = {
            method: options.method || 'GET',
            headers: options.headers || {},
            timeout: options.signal?._timeout || 180000
        };

        const req = client.request(url, requestOptions, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                resolve({
                    ok: res.statusCode >= 200 && res.statusCode < 300,
                    status: res.statusCode,
                    json: async () => { try { return JSON.parse(data); } catch(e) { return { raw: data, error: e.message }; } },
                    text: async () => data
                });
            });
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request timeout'));
        });

        if (options.body) {
            req.write(options.body);
        }

        req.end();
    });
}

class ToolExecutor {
    constructor(serverUrl = 'http://127.0.0.1:3000') {
        this.serverUrl = (serverUrl || 'http://127.0.0.1:3000').replace('localhost', '127.0.0.1');
        this.executionCache = new Map();
        this.rateLimiter = new Map();
        
        // MCP Ecosystem integration
        try {
            this.mcpClientManager = new MCPClientManager();
        } catch (e) {
            this.mcpClientManager = null;
        }

        // Tool safety classification - strictly mutually exclusive
        this.toolCategories = {
            // Read-only tools - safe for parallel execution
            readonly: [
                'READ_FILE',
                'LIST_FILES',
                'INSPECT_MEDIA',
                'ANALYZE_IMAGE',
                'INSPECT_IMAGE',
                'INSPECT_SPREADSHEET',
                'INSPECT_DOCUMENT',
                'GET_MEDIA_TRANSCRIPT',
                'WEB_SEARCH',
                'SEARCH',
                'ACADEMIC_SEARCH',
                'SEARCH_EXPERIENCE',
                'SEARCH_EXPERIENCES',
                'READ_URL',
                'FETCH_WEBPAGE',
                'VERIFY_SOURCE',
                'CHECK_COOKIE_STATUS',
                'REQUEST_CREDENTIALS',
                'GET_BACKGROUND_TASK_STATUS'
            ],
            // Write tools - must be sequential to avoid conflicts
            write: [
                'WRITE_FILE',
                'SAVE_FILE',
                'SAVE_EXPERIENCE',
                'UPDATE_EXPERIENCE',
                'DELETE_FILE',
                'RUN_CODE',
                'RUN_CMD',
                'SAVE_COOKIE',
                'START_BACKGROUND_TASK',
                'START_BACKGROUND_SHORTS_TASK',
                'MANAGE_BACKGROUND_TASK',
                'KILL_BACKGROUND_TASK',
                'CLEAN_OLD_OUTPUTS'
            ],
            // Heavy tools - rate limited (Puppeteer browser, video processing, image generation)
            heavy: [
                'BROWSE_WEB',
                'BROWSER_ACTION',
                'SCRAPE_SOCIAL_MEDIA',
                'GENERATE_IMAGE',
                'DOWNLOAD_VIDEO',
                'MERGE_AUDIO_VIDEO',
                'EXTRACT_AUDIO',
                'EXTRACT_VIDEO_FRAMES'
            ]
        };

        // 🛡️ HITL (Human-in-the-Loop) External Side-Effect Safety Registry
        // Tự động yêu cầu xác nhận người dùng khi chạy ngoài chế độ benchmark
        this.toolRegistry = {
            PAYMENT: { requiresApproval: true, riskLevel: 'CRITICAL', reason: 'Giao dịch thanh toán hoặc chi tiêu tài chính' },
            BILLING_TRANSFER: { requiresApproval: true, riskLevel: 'CRITICAL', reason: 'Chuyển khoản hoặc thay đổi thanh toán' },
            DEPLOY_SYSTEM: { requiresApproval: true, riskLevel: 'CRITICAL', reason: 'Triển khai hệ thống hoặc thay đổi hạ tầng production' },
            MODIFY_PERMISSIONS: { requiresApproval: true, riskLevel: 'CRITICAL', reason: 'Thay đổi quyền truy cập hoặc chính sách bảo mật' },
            CHANGE_ACCESS_CONTROL: { requiresApproval: true, riskLevel: 'CRITICAL', reason: 'Chỉnh sửa kiểm soát truy cập ACL' },
            SEND_EMAIL: { requiresApproval: true, riskLevel: 'HIGH', reason: 'Gửi email ra bên ngoài (có tác động không thể thu hồi)' },
            SEND_MAIL: { requiresApproval: true, riskLevel: 'HIGH', reason: 'Gửi email ra bên ngoài (có tác động không thể thu hồi)' },
            DELETE_FILE: { requiresApproval: true, riskLevel: 'HIGH', reason: 'Xóa tệp vĩnh viễn trên hệ thống' },
            SUBMIT_FORM: { requiresApproval: true, riskLevel: 'HIGH', reason: 'Gửi dữ liệu biểu mẫu lên trang web bên ngoài' },
            BROWSER_SUBMIT: { requiresApproval: true, riskLevel: 'HIGH', reason: 'Gửi biểu mẫu / bấm Submit trên trình duyệt web' },
            CLEAN_OLD_OUTPUTS: { requiresApproval: true, riskLevel: 'MEDIUM', reason: 'Dọn dẹp/xóa hàng loạt tệp đầu ra cũ' }
        };
        this.workspaceRoot = path.resolve(__dirname, '..');
        this.governance = null;
        this.recoveryRouter = null;
        this.memorySystem = null;
    }

    /**
     * Attach Level 7 SecurityGovernance, ToolRecoveryRouter, and Tool Memory cleanly.
     */
    attachEvolution({ governance = null, recoveryRouter = null, memorySystem = null } = {}) {
        this.governance = governance || this.governance;
        this.recoveryRouter = recoveryRouter || this.recoveryRouter;
        this.memorySystem = memorySystem || this.memorySystem;
        return this;
    }

    /**
     * 🛡️ HITL Safety Gate: Kiểm tra tool có yêu cầu xác nhận từ người dùng hay không
     */
    checkApprovalRequired(toolName, args = {}, context = {}) {
        // Critical actions (PAYMENT, DEPLOY_SYSTEM, MODIFY_PERMISSIONS) require explicit approval even outside normal flow unless explicitly approved in approvedTools
        if (this.governance && typeof this.governance.checkHighImpactApproval === 'function') {
            const govHitl = this.governance.checkHighImpactApproval(toolName, args, context);
            if (govHitl.requiresApproval) return govHitl;
        }

        // Không chặn khi chạy chế độ benchmark tự động hoặc đã được cấp quyền tường minh
        if (context?.benchmark || context?.autoApprove === true) {
            return { requiresApproval: false };
        }
        const approvedList = Array.isArray(context?.approvedTools) ? context.approvedTools : [];
        if (approvedList.includes(toolName) || approvedList.includes('*')) {
            return { requiresApproval: false };
        }

        const policy = this.toolRegistry[toolName];
        if (policy && policy.requiresApproval) {
            return {
                requiresApproval: true,
                riskLevel: policy.riskLevel,
                reason: policy.reason,
                tool: toolName
            };
        }

        // Kiểm tra ghi đè/xóa tệp ngoài thư mục workspace cho phép
        if (toolName === 'WRITE_FILE' || toolName === 'SAVE_FILE') {
            const target = args?.filePath || args?.path || args?.filename || '';
            if (target && path.isAbsolute(target)) {
                const resolved = path.resolve(target);
                const geminiOut = path.resolve(process.env.OUTPUT_DIR || 'C:\\Users\\Nam\\Desktop\\gemini');
                const inWorkspace = resolved.toLowerCase().startsWith(this.workspaceRoot.toLowerCase());
                const inGeminiOut = resolved.toLowerCase().startsWith(geminiOut.toLowerCase());
                if (!inWorkspace && !inGeminiOut) {
                    return {
                        requiresApproval: true,
                        riskLevel: 'HIGH',
                        reason: `Ghi/sửa tệp nằm ngoài thư mục workspace: ${resolved}`,
                        tool: toolName
                    };
                }
            }
        }

        // Kiểm tra hành động submit/post form trong BROWSER_ACTION / BROWSE_WEB
        if (toolName === 'BROWSER_ACTION' || toolName === 'BROWSE_WEB') {
            const actions = Array.isArray(args?.actions) ? args.actions : [];
            const hasSubmit = actions.some(a => /submit|send_mail|checkout|purchase|delete_account/i.test(String(a?.type || a?.action || a?.selector || '')));
            if (hasSubmit) {
                return {
                    requiresApproval: true,
                    riskLevel: 'HIGH',
                    reason: 'Chuỗi thao tác trình duyệt có chứa hành động gửi biểu mẫu / giao dịch ra ngoài',
                    tool: toolName
                };
            }
        }

        return { requiresApproval: false };
    }

    /**
     * Execute multiple tool calls with intelligent parallelization, preserving exact input call index order.
     */
    async executeTools(toolCalls, context = {}) {
        if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
            return [];
        }

        // Classify each tool call into strictly ONE category while retaining original index
        const readonly = [];
        const heavy = [];
        const writes = [];
        const others = [];

        toolCalls.forEach((tool, idx) => {
            const entry = { tool, idx };
            if (this.isWrite(tool.name)) {
                writes.push(entry);
            } else if (this.isHeavy(tool.name)) {
                heavy.push(entry);
            } else if (this.isReadOnly(tool.name)) {
                readonly.push(entry);
            } else {
                others.push(entry);
            }
        });

        const results = new Array(toolCalls.length);

        // PHASE 1: Execute all read-only tools and other queries in parallel
        const fastParallel = [...readonly, ...others];
        if (fastParallel.length > 0) {
            console.log(`⚡ Executing ${fastParallel.length} fast tools in parallel (read-only/query)`);
            const readSettled = await Promise.allSettled(
                fastParallel.map(item => this.executeSingleTool(item.tool, context))
            );
            const unwrapped = this.unwrapSettled(readSettled);
            fastParallel.forEach((item, pos) => { results[item.idx] = unwrapped[pos]; });
        }

        // PHASE 2: Execute heavy tools with rate limiting (parallel but throttled)
        if (heavy.length > 0) {
            console.log(`🔥 Executing ${heavy.length} heavy tools with rate limiting`);
            const heavyResults = await this.executeWithRateLimit(heavy.map(item => item.tool), context);
            heavy.forEach((item, pos) => { results[item.idx] = heavyResults[pos]; });
        }

        // PHASE 3: Execute write tools sequentially to avoid conflicts
        if (writes.length > 0) {
            console.log(`📝 Executing ${writes.length} write tools sequentially`);
            for (const item of writes) {
                results[item.idx] = await this.executeSingleTool(item.tool, context);
            }
        }

        return results;
    }

    /**
     * Invalidate all file-related caches when files are written, modified, or executed
     */
    invalidateFileCache() {
        for (const key of this.executionCache.keys()) {
            if (key.startsWith('LIST_FILES:') || key.startsWith('READ_FILE:')) {
                this.executionCache.delete(key);
            }
        }
    }

    /**
     * 📦 STANDARDIZED TOOL OUTPUT ENVELOPE
     * Bọc mọi kết quả công cụ theo một JSON Envelope chuẩn duy nhất.
     * Tự động thu gọn nếu > 4000 ký tự (lưu full ra artifacts).
     * Tách log kỹ thuật sang debug_log, không để rò rỉ vào context LLM.
     */
    wrapToolEnvelope(toolName, args, rawResult, context = {}) {
        const artifacts = [];
        let status = 'ok';
        let error = null;
        let summary = '';
        let data = '';
        let pagination = null;

        try {
            const artifactsDir = path.join(__dirname, '..', 'output', 'artifacts');
            if (!fsSync.existsSync(artifactsDir)) fsSync.mkdirSync(artifactsDir, { recursive: true });
            const logsDir = path.join(__dirname, '..', 'output', 'logs');
            if (!fsSync.existsSync(logsDir)) fsSync.mkdirSync(logsDir, { recursive: true });

            if (!rawResult || rawResult.success === false) {
                status = 'error';
                error = rawResult?.error || 'Tool execution failed';
                summary = `Công cụ ${toolName} thất bại: ${String(error).slice(0, 200)}`;
                data = rawResult?.output || rawResult?.data || rawResult?.result || '';
            } else {
                status = 'ok';
            }

            // Phân loại xử lý theo từng nhóm công cụ
            if (toolName === 'RUN_CODE' || toolName === 'PYTHON' || toolName === 'CODE_INTERPRETER') {
                const stdout = rawResult.output !== undefined ? rawResult.output : (rawResult.stdout !== undefined ? rawResult.stdout : '');
                const stderr = rawResult.error || rawResult.stderr || '';
                const execTime = rawResult.executionTimeMs || 0;
                const lang = rawResult.language || args?.language || 'python';

                // Tách toàn bộ log hạ tầng/pip/timing + stderr vào file debug_log riêng (disk only)
                const debugLogPath = path.join(logsDir, `exec_${Date.now()}_${Math.random().toString(36).substr(2, 6)}.log`);
                const debugContent = `[TOOL: ${toolName}]\nLang: ${lang} | Time: ${execTime}ms | ExitCode: ${rawResult.exitCode}\n=== STDERR ===\n${stderr}\n=== STDOUT ===\n${stdout}`;
                try { fsSync.writeFileSync(debugLogPath, debugContent, 'utf8'); } catch(e) {}

                if (rawResult.success === false || (rawResult.exitCode !== undefined && rawResult.exitCode !== 0)) {
                    status = 'error';
                    error = stderr || `Exit code ${rawResult.exitCode}`;
                    summary = `Chạy mã ${lang} lỗi (${execTime}ms): ${String(error).slice(0, 200)}`;
                    data = stdout || String(error);
                } else {
                    summary = `Thực thi mã ${lang} thành công (${execTime}ms). Độ dài đầu ra: ${stdout.length} ký tự.`;
                    // Giữ nguyên stdout thô vào data — tuyệt đối không dùng regex đoán đáp án ở ToolExecutor
                    data = stdout;
                }
            } else if (toolName === 'WEB_SEARCH' || toolName === 'SEARCH') {
                const results = rawResult.results || rawResult.data || rawResult;
                const count = Array.isArray(results) ? results.length : (results?.count || (results ? 1 : 0));
                summary = `Tìm kiếm thành công với ${count} kết quả.`;
                data = results;
                pagination = {
                    returned_count: count,
                    total_available: rawResult.total !== undefined ? rawResult.total : count,
                    has_next_page: Boolean(rawResult.hasNextPage || rawResult.has_next),
                    next_cursor: rawResult.nextPage || rawResult.next_cursor || null
                };
            } else if (toolName === 'READ_FILE' || toolName === 'READ_URL' || toolName === 'BROWSE_WEB' || toolName === 'SCRAPE_URL') {
                data = rawResult.content !== undefined ? rawResult.content : (rawResult.text !== undefined ? rawResult.text : (rawResult.data !== undefined ? rawResult.data : rawResult));
                const len = typeof data === 'string' ? data.length : JSON.stringify(data).length;
                summary = `Đã đọc thành công nội dung (${len} ký tự).`;
            } else if (toolName === 'SEARCH_ARTIFACT') {
                data = rawResult.snippets !== undefined ? rawResult.snippets : (rawResult.data !== undefined ? rawResult.data : rawResult);
                const targetPath = args?.file_path || args?.filePath || rawResult.filePath || 'artifact';
                artifacts.push(targetPath);
                const matches = rawResult.matchesCount !== undefined ? rawResult.matchesCount : (Array.isArray(data) ? data.length : 1);
                const totalNote = rawResult.totalMatches && rawResult.totalMatches > matches ? ` (tổng ${rawResult.totalMatches} vị trí, mode=${rawResult.matchMode || 'exact'})` : (rawResult.matchMode ? ` (mode=${rawResult.matchMode})` : '');
                summary = `Tìm kiếm trong artifact [${path.basename(targetPath)}]: tìm thấy ${matches} đoạn trích ngữ cảnh${totalNote} với từ khóa '${args?.keywords || ''}'.`;
            } else if (toolName === 'WRITE_FILE' || toolName === 'SAVE_FILE') {
                const targetPath = rawResult.filePath || rawResult.path || args?.filePath || args?.path || 'file';
                artifacts.push(targetPath);
                summary = `Đã ghi tệp thành công tại ${targetPath}.`;
                data = { path: targetPath, filePath: targetPath, size: rawResult.size || rawResult.bytes || 0 };
            } else {
                data = rawResult.result !== undefined ? rawResult.result : (rawResult.data !== undefined ? rawResult.data : rawResult);
                summary = `Hoàn thành thao tác ${toolName}.`;
            }

            // TOOL OUTPUT COMPACTION: Bảo toàn tối đa 14,000 ký tự cho các công cụ mật độ dữ liệu cao (Code/Doc/URL), 4,000 cho Search list
            const HIGH_FIDELITY_TOOLS = new Set([
                'RUN_CODE', 'PYTHON', 'CODE_INTERPRETER', 'RUN_CMD',
                'READ_URL', 'FETCH_WEBPAGE', 'BROWSE_WEB', 'SCRAPE_URL',
                'READ_FILE', 'INSPECT_SPREADSHEET', 'INSPECT_DOCUMENT', 'SEARCH_ARTIFACT'
            ]);
            const compactLimit = HIGH_FIDELITY_TOOLS.has(toolName) ? 14000 : 4000;
            let stringifiedData = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
            if (stringifiedData && stringifiedData.length > compactLimit) {
                const totalChars = stringifiedData.length;
                const artifactFile = path.join(artifactsDir, `artifact_${toolName}_${Date.now()}_${Math.random().toString(36).substr(2, 6)}.txt`);
                try {
                    fsSync.writeFileSync(artifactFile, stringifiedData, 'utf8');
                    artifacts.push(artifactFile);
                } catch(e) {}

                summary = `Nội dung đã bị cắt (tổng ${totalChars} ký tự). Đã lưu toàn văn tại ${artifactFile}. Hãy gọi SEARCH_ARTIFACT(file_path='${artifactFile}', keywords='...') để tra chi tiết trước khi kết luận.`;
                const headLen = Math.floor(compactLimit * 0.4);
                const tailLen = compactLimit - headLen;
                const head = stringifiedData.slice(0, headLen);
                const tail = stringifiedData.slice(-tailLen);
                const truncatedCount = totalChars - compactLimit;
                stringifiedData = `${head}\n\n... [TRUNCATED ${truncatedCount} CHARACTERS — FULL DATA SAVED TO ARTIFACT: ${artifactFile}\nSummary: ${summary}] ...\n\n${tail}`;
                data = stringifiedData;
            }

        } catch (envelopeErr) {
            status = 'error';
            error = envelopeErr.message;
            summary = `Lỗi đóng gói Tool Envelope: ${envelopeErr.message}`;
        }

        return {
            status,
            success: status === 'ok',
            tool: toolName,
            summary: summary.slice(0, 300),
            data,
            result: data,
            pagination,
            artifacts,
            error
        };
    }

    /**
     * Execute single tool with caching and retry
     */
    async executeSingleTool(tool, context = {}, attempt = 1) {
        const rawName = tool.name;
        const name = this._normalizeToolName(rawName);
        const args = tool.args;
        const toolStartMs = Date.now();

        // 🛡️ Least-Privilege Role Authorization Check (Level 7 Safety)
        if (this.governance && typeof this.governance.authorizeToolCall === 'function') {
            const authCheck = this.governance.authorizeToolCall({
                agentRole: context?.agentRole || context?.agent || 'developer',
                toolName: name,
                args,
                context
            });
            if (!authCheck.allowed) {
                return {
                    ...this.wrapToolEnvelope(name, args, { success: false, error: authCheck.reason }, context),
                    errorDiagnosis: { toolName: name, category: 'LEAST_PRIVILEGE_BLOCKED', retryable: false, summary: authCheck.reason },
                    attempt
                };
            }
        }

        // 🛡️ HITL Safety Gate: Chặn hành động tác động ngoài nếu chưa được người dùng duyệt
        const approvalCheck = this.checkApprovalRequired(name, args, context);
        if (approvalCheck.requiresApproval) {
            console.warn(`🛡️ [HITL Gate] Tạm dừng công cụ [${name}] chờ người dùng phê duyệt: ${approvalCheck.reason}`);
            return {
                status: 'waiting_approval',
                success: false,
                requiresApproval: true,
                riskLevel: approvalCheck.riskLevel,
                tool: name,
                args,
                summary: `Hành động [${name}] yêu cầu xác nhận từ người dùng trước khi thực thi: ${approvalCheck.reason}`,
                data: {
                    waitingApproval: true,
                    tool: name,
                    riskLevel: approvalCheck.riskLevel,
                    reason: approvalCheck.reason,
                    args
                },
                result: null,
                artifacts: [],
                error: `WAITING_APPROVAL: ${approvalCheck.reason}`,
                attempt
            };
        }

        // Bỏ qua cache hoàn toàn nếu:
        // 1. Agent là Critic (Quality Gate bắt buộc phải kiểm tra dữ liệu sống trên đĩa)
        // 2. Tool là LIST_FILES (thư mục luôn thay đổi khi Agent tạo/xóa file)
        // 3. context yêu cầu noCache
        const isCritic = context.agentRole === 'critic' || context.agent === 'critic';
        const shouldBypassCache = isCritic || context.noCache === true || name === 'LIST_FILES';

        // Check cache for idempotent operations
        if (!shouldBypassCache && this.isReadOnly(name)) {
            const cacheKey = this.getCacheKey(name, args);
            if (this.executionCache.has(cacheKey)) {
                console.log(`💾 Cache hit for ${name}`);
                const cachedEnvelope = this.executionCache.get(cacheKey);
                return {
                    ...cachedEnvelope,
                    cached: true,
                    attempt: attempt
                };
            }
        }

        try {
            const rawResult = await this.callToolAPI(name, args, context);

            // Khi có thao tác ghi hoặc chạy lệnh (WRITE_FILE, RUN_CMD, RUN_CODE, DELETE_FILE),
            // bắt buộc xóa sạch cache file để Critic và các bước sau luôn thấy dữ liệu mới nhất
            if (this.isWrite(name)) {
                this.invalidateFileCache();
            }

            const envelope = this.wrapToolEnvelope(name, args, rawResult, context);
            const toolLatencyMs = Date.now() - toolStartMs;

            // 🛡️ Untrusted External Content, Prompt Injection & Secret Redaction Defense
            const isExternalUntrusted = /^(?:READ_URL|FETCH_WEBPAGE|BROWSE_WEB|WEB_SEARCH|SEARCH|ACADEMIC_SEARCH|READ_FILE|SEARCH_ARTIFACT|INSPECT_DOCUMENT|SCRAPE_SOCIAL_MEDIA|SCRAPE_URL)$/i.test(name) || name.startsWith('mcp__');
            if (isExternalUntrusted && envelope.status === 'ok' && this.recoveryRouter && envelope.data) {
                const rawStr = typeof envelope.data === 'string' ? envelope.data : JSON.stringify(envelope.data);
                const san = this.recoveryRouter.sanitizeUntrustedExternalContent(rawStr, { sourceTool: name, sourceUrl: args?.url || args?.filePath || '' });
                if (san.injectionDetected) {
                    envelope.data = san.text;
                    envelope.result = san.text;
                    envelope.promptInjectionSanitized = true;
                    if (this.governance) {
                        this.governance.logAudit('EXTERNAL_PROMPT_INJECTION_SANITIZED', { toolName: name, patternsCount: san.blockedPatterns.length });
                    }
                }
            }
            if (this.governance && typeof require('../core/evolution/SecurityGovernance').redactSecrets === 'function') {
                const { redactSecrets } = require('../core/evolution/SecurityGovernance');
                if (typeof envelope.data === 'string' || (envelope.data && typeof envelope.data === 'object')) {
                    envelope.data = redactSecrets(envelope.data);
                }
                if (typeof envelope.result === 'string' || (envelope.result && typeof envelope.result === 'object')) {
                    envelope.result = redactSecrets(envelope.result);
                }
                if (envelope.summary) envelope.summary = redactSecrets(envelope.summary);
                if (envelope.error) envelope.error = redactSecrets(envelope.error);
            }

            // Record live Tool Memory outcome & attach structured recovery guidance when tool fails
            let errorDiagnosis = null;
            let recoveryRecommendation = null;
            if (envelope.status === 'error' && this.recoveryRouter) {
                errorDiagnosis = this.recoveryRouter.diagnoseFailure(name, envelope.error || '', rawResult);
                recoveryRecommendation = this.recoveryRouter.recommendRecovery(errorDiagnosis, {
                    attemptCount: attempt,
                    domain: context?.domain || 'general'
                });
            }
            if (this.memorySystem && context?.enableToolMemory !== false && !context?.harnessProbe) {
                try {
                    this.memorySystem.recordToolOutcome({
                        toolName: name,
                        taskType: context?.domain || 'general',
                        success: envelope.status === 'ok',
                        latencyMs: toolLatencyMs,
                        errorCategory: errorDiagnosis?.category || null,
                        errorMessage: envelope.error || null
                    });
                } catch (_) {}
            }

            // Cache successful read-only results (ngoại trừ LIST_FILES)
            if (!shouldBypassCache && this.isReadOnly(name) && name !== 'LIST_FILES' && envelope.status === 'ok') {
                const cacheKey = this.getCacheKey(name, args);
                this.executionCache.set(cacheKey, envelope);

                // Expire cache after 2 minutes
                setTimeout(() => this.executionCache.delete(cacheKey), 120000);
            }

            return {
                ...envelope,
                ...(errorDiagnosis ? { errorDiagnosis, recoveryRecommendation } : {}),
                latencyMs: toolLatencyMs,
                attempt: attempt
            };

        } catch (error) {
            console.error(`❌ Tool ${name} failed (attempt ${attempt}):`, error.message);

            // Retry logic for transient failures
            if (attempt < 3 && this.isRetryable(error)) {
                await new Promise(r => setTimeout(r, 1000 * attempt));
                return await this.executeSingleTool(tool, context, attempt + 1);
            }

            const errEnv = this.wrapToolEnvelope(name, args, { success: false, error: error.message }, context);
            const toolLatencyMs = Date.now() - toolStartMs;
            const errorDiagnosis = this.recoveryRouter ? this.recoveryRouter.diagnoseFailure(name, error.message) : null;
            const recoveryRecommendation = (this.recoveryRouter && errorDiagnosis)
                ? this.recoveryRouter.recommendRecovery(errorDiagnosis, { attemptCount: attempt, domain: context?.domain || 'general' })
                : null;
            if (this.memorySystem && context?.enableToolMemory !== false && !context?.harnessProbe) {
                try {
                    this.memorySystem.recordToolOutcome({
                        toolName: name,
                        taskType: context?.domain || 'general',
                        success: false,
                        latencyMs: toolLatencyMs,
                        errorCategory: errorDiagnosis?.category || 'NETWORK_TRANSIENT',
                        errorMessage: error.message
                    });
                } catch (_) {}
            }

            return {
                ...errEnv,
                ...(errorDiagnosis ? { errorDiagnosis, recoveryRecommendation } : {}),
                latencyMs: toolLatencyMs,
                attempt: attempt
            };
        }
    }

    /**
     * Execute tools with rate limiting
     */
    async executeWithRateLimit(tools, context, limit = 3) {
        const results = [];
        const queue = [...tools];

        while (queue.length > 0) {
            const batch = queue.splice(0, limit);
            const batchResults = await Promise.allSettled(
                batch.map(tool => this.executeSingleTool(tool, context))
            );
            results.push(...this.unwrapSettled(batchResults));

            // Rate limit delay
            if (queue.length > 0) {
                await new Promise(r => setTimeout(r, 2000));
            }
        }

        return results;
    }

    /**
     * Call tool API endpoint
     */
    async callToolAPI(toolName, args, context) {
        const cleanName = this._normalizeToolName(toolName);
        // Handle MCP tools via MCPClientManager
        if (this.mcpClientManager && (this.mcpClientManager.isMCPTool(cleanName) || this.mcpClientManager.isMCPTool(toolName))) {
            return await this.mcpClientManager.executeTool(cleanName, args);
        }

        // Auto-detect Python for RUN_CODE if not specified
        if ((cleanName === 'RUN_CODE' || cleanName === 'PYTHON' || cleanName === 'CODE_INTERPRETER') && args && typeof args === 'object') {
            if (!args.language) {
                const codeStr = String(args.code || '');
                if (/(?:^|\n)(?:import |from |def |print\(|pd\.|np\.|open\(|with open|for .* in |if __name__)/.test(codeStr)) {
                    args.language = 'python';
                }
            }
        }
        const endpoint = this.getToolEndpoint(cleanName);

        const reqSignal = context?.signal
            ? (typeof AbortSignal.any === 'function'
                ? AbortSignal.any([AbortSignal.timeout(90000), context.signal])
                : context.signal)
            : AbortSignal.timeout(90000);

        let requestBodyPayload = args;
        if (args && typeof args === 'object' && !Array.isArray(args)) {
            const extra = {};
            if (context?.attachment) extra.__attachment = context.attachment;
            if (cleanName === 'ANALYZE_IMAGE' || cleanName === 'INSPECT_IMAGE') {
                if (context?.model) extra.__preferredModel = context.model;
                if (context?.strictPinnedModel) extra.__strictPinnedModel = true;
            }
            if (Object.keys(extra).length > 0) {
                requestBodyPayload = { ...args, ...extra };
            }
        }

        const response = await fetch(`${this.serverUrl}${endpoint}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': context.authToken ? `Bearer ${context.authToken}` : ''
            },
            body: JSON.stringify(requestBodyPayload),
            signal: reqSignal
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`${toolName} API error (${response.status}): ${error}`);
        }

        return await response.json();
    }

    /**
     * Normalize tool name by removing namespace prefixes like system:, tools:, default_api:
     */
    _normalizeToolName(toolName) {
        if (!toolName || typeof toolName !== 'string') return '';
        return toolName.trim().replace(/^(system|tools|default_api|assistant)[:._]/i, '');
    }

    /**
     * Map tool names to API endpoints
     */
    getToolEndpoint(toolName) {
        const clean = this._normalizeToolName(toolName);
        const mapping = {
            'READ_FILE': '/api/read-file',
            'WRITE_FILE': '/api/save-file',
            'SAVE_FILE': '/api/save-file',
            'LIST_FILES': '/api/list-files',
            'INSPECT_MEDIA': '/api/inspect-media',
            'SEARCH_ARTIFACT': '/api/search-artifact',
            'DELETE_FILE': '/api/delete-file',
            'WEB_SEARCH': '/api/search',
            'SEARCH': '/api/search',
            'ACADEMIC_SEARCH': '/api/academic/search',
            'READ_URL': '/api/fetch-webpage',
            'FETCH_WEBPAGE': '/api/fetch-webpage',
            'BROWSE_WEB': '/api/browse-web',
            'SCRAPE_SOCIAL_MEDIA': '/api/scrape-social',
            'DOWNLOAD_VIDEO': '/api/download-video',
            'BROWSER_ACTION': '/api/browse-web',
            'REQUEST_CREDENTIALS': '/api/request-credentials',
            'SEARCH_EXPERIENCE': '/api/search-experiences',
            'SEARCH_EXPERIENCES': '/api/search-experiences',
            'SAVE_EXPERIENCE': '/api/save-experience',
            'UPDATE_EXPERIENCE': '/api/update-experience',
            'RUN_CODE': '/api/run-code',
            'PYTHON': '/api/run-code',
            'PYTHON_CODE': '/api/run-code',
            'CODE_INTERPRETER': '/api/run-code',
            'RUN_CMD': '/api/run-cmd',
            'EXEC': '/api/run-cmd',
            'EXECUTE': '/api/run-cmd',
            'EXECUTE_COMMAND': '/api/run-cmd',
            'BASH': '/api/run-cmd',
            'SHELL': '/api/run-cmd',
            'CMD': '/api/run-cmd',
            'GENERATE_IMAGE': '/api/generate-image',
            'START_BACKGROUND_TASK': '/api/tasks/start-task',
            'START_BACKGROUND_SHORTS_TASK': '/api/tasks/start-shorts-job',
            'MANAGE_BACKGROUND_TASK': '/api/tasks/manage-task',
            'GET_BACKGROUND_TASK_STATUS': '/api/tasks/manage-task',
            'KILL_BACKGROUND_TASK': '/api/tasks/manage-task',
            'CLEAN_OLD_OUTPUTS': '/api/clean-outputs',
            'MERGE_AUDIO_VIDEO': '/api/merge-audio-video',
            'EXTRACT_AUDIO': '/api/extract-audio',
            'INSPECT_SPREADSHEET': '/api/inspect-spreadsheet',
            'INSPECT_DOCUMENT': '/api/inspect-document',
            'GET_MEDIA_TRANSCRIPT': '/api/get-media-transcript',
            'EXTRACT_VIDEO_FRAMES': '/api/extract-video-frames',
            'ANALYZE_IMAGE': '/api/analyze-image',
            'INSPECT_IMAGE': '/api/analyze-image'
        };

        return mapping[clean] || mapping[toolName] || `/api/${clean.toLowerCase().replace(/_/g, '-')}`;
    }

    /**
     * Get Google Gemini Function Declarations for all available tools.
     * When options.focusedAnalytical === true, returns a lean 16-tool analytical/research/code/media set
     * (cuts ~2,800 wasted schema tokens/turn and excludes unrelated side-effect/social/demo MCP tools).
     */
    getToolDefinitions(options = {}) {
        if (options && options.focusedAnalytical === true) {
            return [
                {
                    name: 'WEB_SEARCH',
                    description: 'Search the live internet (DuckDuckGo, Bing, Wikipedia, OpenAlex, Semantic Scholar, arXiv, ClinicalTrials). Follow up by reading primary URLs with READ_URL.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            query: { type: 'STRING', description: 'Search query keywords' },
                            limit: { type: 'NUMBER', description: 'Max results (default 6)' }
                        },
                        required: ['query']
                    }
                },
                {
                    name: 'ACADEMIC_SEARCH',
                    description: 'Search peer-reviewed papers and preprints across PubMed, Europe PMC, Crossref, OpenAlex, Semantic Scholar, and arXiv. Pass authorName + sortBy="earliest" to get an author\'s complete chronological bibliography with exact publication dates (YYYY-MM-DD).',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            query: { type: 'STRING', description: 'Paper title, DOI, or scientific keywords' },
                            authorName: { type: 'STRING', description: 'Optional full author name to retrieve complete chronological bibliography sorted by publication date' },
                            sortBy: { type: 'STRING', description: '"earliest" | "latest" | "relevance" (use "earliest" with authorName to find an author\'s first paper)' },
                            limit: { type: 'NUMBER', description: 'Max results (default 6, or 20 for author bibliography)' }
                        },
                        required: ['query']
                    }
                },
                {
                    name: 'READ_URL',
                    description: 'Fetch and extract full text, tables, image URLs ([IMAGE: ... | url]), GitHub issue timelines, OpenReview reviews, museum collections, arXiv listings, or PDF content from a URL (up to 45k chars). For historical Wikipedia or Wayback pages, pass asOfDate="YYYY-MM-DD" (or "YYYY"). For exact Wikipedia total edit counts up to asOfDate, pass countRevisions=true. To find the exact date a keyword/fact was FIRST added to a Wikipedia article, pass findFirstAdded="<keyword>". When finding when a PICTURE/IMAGE of someone/something was first added, ALSO pass imageOnly=true so plain prose text is ignored.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            url: { type: 'STRING', description: 'Target https:// URL (Wikipedia, GitHub issues/PRs/releases, OpenReview forums, arXiv /list/, PDFs, webpages)' },
                            findText: { type: 'STRING', description: 'Optional heading or keyword to focus extraction around' },
                            asOfDate: { type: 'STRING', description: 'Optional ISO date or year (e.g. "2022-12-31", "2023-06-30", "2021-03-22") for exact historical Wikipedia revision or Wayback snapshot' },
                            countRevisions: { type: 'BOOLEAN', description: 'Set true on a Wikipedia URL to compute the EXACT paginated edit count from inception up to asOfDate' },
                            findFirstAdded: { type: 'STRING', description: 'Keyword or pipe-separated pattern (e.g. "Aquinas|Thomas" or "diagram|section") to binary-search the exact date it was FIRST added to a Wikipedia page' },
                            imageOnly: { type: 'BOOLEAN', description: 'Set true with findFirstAdded on Wikipedia when searching for when an IMAGE/PICTURE/PHOTO (including template images) was first added, ignoring plain text mentions' }
                        },
                        required: ['url']
                    }
                },
                {
                    name: 'BROWSE_WEB',
                    description: 'Headless Chrome browser for JS-rendered pages, interactive clicks/scrolling, accessibility snapshots, or text extraction after a keyword.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            url: { type: 'STRING', description: 'Target https:// URL' },
                            action: { type: 'STRING', description: 'read | screenshot | accessibility_snapshot' },
                            actions: {
                                type: 'ARRAY',
                                description: 'Optional UI actions (click, type, press, scroll, wait, extract)',
                                items: {
                                    type: 'OBJECT',
                                    properties: {
                                        type: { type: 'STRING' },
                                        selector: { type: 'STRING' },
                                        text: { type: 'STRING' },
                                        key: { type: 'STRING' },
                                        findAfter: { type: 'STRING' },
                                        waitMs: { type: 'NUMBER' },
                                        distance: { type: 'NUMBER' }
                                    }
                                }
                            },
                            findAfter: { type: 'STRING', description: 'Optional anchor keyword to extract text following it' },
                            includeSnapshot: { type: 'BOOLEAN', description: 'Return compact YAML accessibility tree' }
                        },
                        required: ['url']
                    }
                },
                {
                    name: 'RUN_CODE',
                    description: 'Execute Python (default) or JavaScript in an isolated sandbox with pandas, openpyxl, PIL, cv2, numpy, sympy, scipy, certifi SSL. For Excel colors (including Theme+Tint), import get_cell_color_hex from utils.excel_color_helper.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            code: { type: 'STRING', description: 'Executable Python or JS code' },
                            language: { type: 'STRING', description: '"python" (default) or "javascript"' },
                            timeout: { type: 'NUMBER', description: 'Timeout in ms (default 30000)' }
                        },
                        required: ['code']
                    }
                },
                {
                    name: 'RUN_CMD',
                    description: 'Run safe shell commands (python, node, yt-dlp, dir, etc.) when CLI tooling is required.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            command: { type: 'STRING', description: 'Command string to run' }
                        },
                        required: ['command']
                    }
                },
                {
                    name: 'READ_FILE',
                    description: 'Read contents of a local file.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            filePath: { type: 'STRING', description: 'Relative or absolute file path' }
                        },
                        required: ['filePath']
                    }
                },
                {
                    name: 'WRITE_FILE',
                    description: 'Write text content to a local file.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            filePath: { type: 'STRING', description: 'Destination file path' },
                            content: { type: 'STRING', description: 'Full file content' }
                        },
                        required: ['filePath', 'content']
                    }
                },
                {
                    name: 'LIST_FILES',
                    description: 'List files in a directory.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            dirPath: { type: 'STRING', description: 'Directory path (default ".")' },
                            recursive: { type: 'BOOLEAN', description: 'Scan recursively' }
                        }
                    }
                },
                {
                    name: 'SEARCH_ARTIFACT',
                    description: 'Search keywords inside truncated large tool output artifacts saved on disk (returns up to 12 contextual snippets across the whole file; supports multi-word co-occurrence search & printed "page N" header lookup in books/PDFs).',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            file_path: { type: 'STRING', description: 'Artifact file path' },
                            keywords: { type: 'STRING', description: 'Exact phrase, printed page query ("page N"), or space-separated co-occurring keywords' }
                        },
                        required: ['file_path', 'keywords']
                    }
                },
                {
                    name: 'INSPECT_SPREADSHEET',
                    description: 'Inspect Excel (.xlsx) or CSV sheets: summary, resolved 6-digit hex cell colors (cell_style, search_color, dump_color_grid), formulas, aggregations, or text search.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            filePath: { type: 'STRING', description: 'Path to .xlsx or .csv file' },
                            action: { type: 'STRING', description: 'summary | cell_style | search_color | dump_color_grid | aggregate | aggregate_all_sheets | search_text' },
                            sheetName: { type: 'STRING', description: 'Optional sheet name' },
                            targetCell: { type: 'STRING', description: 'Cell coordinate for cell_style (e.g. "B4")' },
                            column: { type: 'STRING', description: 'Column name for aggregation' },
                            searchTerm: { type: 'STRING', description: 'Keyword for search_text' }
                        },
                        required: ['filePath']
                    }
                },
                {
                    name: 'INSPECT_DOCUMENT',
                    description: 'Inspect PDF, DOCX, or PPTX files: count pages/slides, search keywords, or extract specific/all pages.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            filePath: { type: 'STRING', description: 'Path to .pdf, .docx, or .pptx file' },
                            action: { type: 'STRING', description: 'summary | page_count | slide_count | search_keyword | extract_page | extract_slide | all_pages | all_slides | render_pages' },
                            keyword: { type: 'STRING', description: 'Keyword to find' },
                            page: { type: 'INTEGER', description: '1-based page/slide number' }
                        },
                        required: ['filePath']
                    }
                },
                {
                    name: 'INSPECT_MEDIA',
                    description: 'Analyze local audio (.mp3/.wav), image (.png/.jpg), or video (.mp4) files via multimodal vision/transcription.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            filePath: { type: 'STRING', description: 'Path to media file' },
                            focus_query: { type: 'STRING', description: 'Specific detail to extract or verify' }
                        },
                        required: ['filePath']
                    }
                },
                {
                    name: 'ANALYZE_IMAGE',
                    description: 'Run targeted high-detail vision/OCR analysis on a local image file OR a remote https:// image URL.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            filePath: { type: 'STRING', description: 'Local path to image file (or https:// image URL)' },
                            url: { type: 'STRING', description: 'Remote https:// image URL (alternative to filePath)' },
                            prompt: { type: 'STRING', description: 'Focused visual question or extraction instruction' }
                        }
                    }
                },
                {
                    name: 'GET_MEDIA_TRANSCRIPT',
                    description: 'Inspect YouTube videos (multimodal vision + audio + subtitles) or local audio files.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            url: { type: 'STRING', description: 'YouTube URL or video ID' },
                            filePath: { type: 'STRING', description: 'Local audio path' },
                            query: { type: 'STRING', description: 'Specific visual/audio question or keyword' }
                        }
                    }
                },
                {
                    name: 'EXTRACT_VIDEO_FRAMES',
                    description: 'Extract PNG frames from a YouTube URL or local video at specified timestamps (in seconds) and analyze them visually with Gemini Vision.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            url: { type: 'STRING', description: 'YouTube URL' },
                            filePath: { type: 'STRING', description: 'Local video path' },
                            timestamps: { type: 'ARRAY', items: { type: 'NUMBER' }, description: 'Timestamps in seconds (e.g. [30, 120])' },
                            query: { type: 'STRING', description: 'Focused visual question to answer from the extracted frames' },
                            maxFrames: { type: 'NUMBER', description: 'Max frames (default 5)' }
                        }
                    }
                }
            ];
        }

        const nativeTools = [
            {
                name: 'READ_FILE',
                description: 'Đọc nội dung của một file trong dự án hoặc thư mục làm việc.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn tương đối hoặc tuyệt đối tới file cần đọc'
                        }
                    },
                    required: ['filePath']
                }
            },
            {
                name: 'WRITE_FILE',
                description: 'Lưu hoặc tạo mới một file với nội dung cụ thể.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn file cần lưu (ví dụ: "src/app.js" hoặc "report.md")'
                        },
                        content: {
                            type: 'STRING',
                            description: 'Toàn bộ nội dung cần ghi vào file'
                        }
                    },
                    required: ['filePath', 'content']
                }
            },
            {
                name: 'LIST_FILES',
                description: 'Liệt kê danh sách các file và thư mục trong dự án.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        dirPath: {
                            type: 'STRING',
                            description: 'Thư mục cần quét (mặc định: ".")'
                        },
                        recursive: {
                            type: 'BOOLEAN',
                            description: 'Có quét đệ quy các thư mục con không'
                        }
                    }
                }
            },
            {
                name: 'INSPECT_MEDIA',
                description: 'Phân tích đa phương thức toàn diện file media (âm thanh .mp3/.wav/.m4a, hình ảnh .png/.jpg/.webp, video .mp4/.mov): tự động thực hiện nhận diện thị giác OCR, đọc cấu trúc bàn cờ/sơ đồ, giải mã âm thanh verbatim transcription, và bóc tách tiến trình video. Có thể gọi trên bất kỳ file media nào trong thư mục hoặc tải về giữa chừng.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn file media cần phân tích (tuyệt đối hoặc tương đối)'
                        },
                        focus_query: {
                            type: 'STRING',
                            description: 'Yêu cầu phân tích cụ thể (ví dụ: bóc tách OCR chính xác từng ký tự, đọc thế cờ, đếm đối tượng, hoặc phiên âm lời thoại)'
                        }
                    },
                    required: ['filePath']
                }
            },
            {
                name: 'SEARCH_ARTIFACT',
                description: 'Tìm kiếm từ khóa, cụm từ hoặc nhiều từ khóa đồng xuất hiện trong cùng đoạn văn của các file lớn (PDF, bảng biểu, bài báo đã lưu trên đĩa). Trả về tối đa 12 đoạn trích ngữ cảnh trải rộng toàn văn bản (±420 ký tự), hỗ trợ tìm số trang in ("page N") khi số trang PDF lệch trang sách do mục lục/lời nói đầu.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        file_path: {
                            type: 'STRING',
                            description: 'Đường dẫn tệp tin cần tìm kiếm (ví dụ output/artifacts/... hoặc đường dẫn tuyệt đối)'
                        },
                        keywords: {
                            type: 'STRING',
                            description: 'Cụm từ chính xác, truy vấn trang ("page N"), hoặc nhiều từ khóa cách nhau bởi dấu cách để tìm đồng xuất hiện'
                        }
                    },
                    required: ['file_path', 'keywords']
                }
            },
            {
                name: 'WEB_SEARCH',
                description: 'Tìm kiếm thông tin đa nguồn trên Internet thời gian thực (DuckDuckGo Stealth, Wikipedia, Tin tức). Dùng để tìm kiếm các đường link trang web và dữ liệu sơ bộ. Sau khi tìm thấy URL tiềm năng (đặc biệt là Wikipedia, bài báo khoa học, trang web chính thức, trang lưu trữ), hãy gọi ngay công cụ READ_URL với URL đó để đọc toàn bộ bảng số liệu hoặc văn bản gốc.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        query: {
                            type: 'STRING',
                            description: 'Từ khóa tìm kiếm'
                        },
                        limit: {
                            type: 'NUMBER',
                            description: 'Số lượng kết quả tối đa cần lấy (mặc định: 6)'
                        }
                    },
                    required: ['query']
                }
            },
            {
                name: 'ACADEMIC_SEARCH',
                description: 'Tra cứu bài báo nghiên cứu khoa học trên PubMed, Crossref, Europe PMC, OpenAlex.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        query: {
                            type: 'STRING',
                            description: 'Từ khóa học thuật hoặc tên bài báo/tác giả'
                        },
                        limit: {
                            type: 'NUMBER',
                            description: 'Số lượng tài liệu cần lấy (mặc định: 6)'
                        }
                    },
                    required: ['query']
                }
            },
            {
                name: 'READ_URL',
                description: 'Đọc và trích xuất toàn văn, bảng dữ liệu, liên kết ảnh [IMAGE: ... | url], OpenReview reviews hoặc PDF từ một URL (tối đa 45.000 ký tự). Hỗ trợ findText, asOfDate (lịch sử Wikipedia/Wayback), countRevisions, findFirstAdded và imageOnly.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn website cần đọc (bắt đầu bằng https://)'
                        },
                        findText: {
                            type: 'STRING',
                            description: 'Từ khóa hoặc tiêu đề mục cần tìm trong trang để tự động cuộn đến và trích xuất vùng văn bản đó'
                        },
                        asOfDate: {
                            type: 'STRING',
                            description: 'Ngày lịch sử YYYY-MM-DD để đọc phiên bản Wikipedia hoặc Wayback Archive'
                        },
                        countRevisions: {
                            type: 'BOOLEAN',
                            description: 'Đặt true với Wikipedia URL để đếm tổng số lần chỉnh sửa chính xác tới asOfDate'
                        },
                        findFirstAdded: {
                            type: 'STRING',
                            description: 'Từ khóa tìm ngày đầu tiên xuất hiện trên lịch sử Wikipedia'
                        },
                        imageOnly: {
                            type: 'BOOLEAN',
                            description: 'Đặt true cùng findFirstAdded khi tìm ngày đầu tiên một HÌNH ẢNH xuất hiện'
                        }
                    },
                    required: ['url']
                }
            },
            {
                name: 'DOWNLOAD_VIDEO',
                description: 'Tải video trực tiếp từ các nền tảng mạng xã hội (Facebook Reels, TikTok, YouTube...). Tự động áp dụng CookieVault Facebook và lưu file .mp4 vào thư mục gemini hôm nay.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn URL của video hoặc Reel cần tải'
                        },
                        outputFileName: {
                            type: 'STRING',
                            description: 'Tên file mp4 mong muốn lưu (ví dụ: reel_download.mp4, hoặc để trống)'
                        }
                    },
                    required: ['url']
                }
            },
            {
                name: 'SCRAPE_SOCIAL_MEDIA',
                description: 'Bóc tách dữ liệu đa mạng xã hội chuyên sâu: lấy chuẩn xác Caption, Lượt xem, Lượt thích, Bình luận, Tác giả cho 10+ mạng xã hội (Facebook, TikTok, YouTube, Instagram, X/Twitter, Reddit, Threads, LinkedIn, Pinterest, Bluesky).',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn URL bài viết/video mạng xã hội cần bóc tách'
                        },
                        headless: {
                            type: 'BOOLEAN',
                            description: 'Chạy ngầm (mặc định true)'
                        }
                    },
                    required: ['url']
                }
            },
            {
                name: 'BROWSE_WEB',
                description: 'Trình duyệt web thông minh tự động (Puppeteer Stealth): mở Chrome, tương tác giao diện trực tiếp tuần tự (click, type, press, scroll, wait, extract), trích xuất Accessibility Tree siêu tinh gọn (100-300 tokens) hoặc trích xuất từ ngữ/văn bản theo mốc từ khóa.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn website cần truy cập (bắt đầu bằng https://)'
                        },
                        action: {
                            type: 'STRING',
                            description: 'Hành động chính: read (đọc nội dung), screenshot (chụp ảnh màn hình), accessibility_snapshot (lấy cây trợ năng siêu rút gọn)'
                        },
                        actions: {
                            type: 'ARRAY',
                            description: 'Danh sách các thao tác tương tác giao diện tuần tự trên web (click nút/link, nhập form, chờ dữ liệu, trích xuất text)',
                            items: {
                                type: 'OBJECT',
                                properties: {
                                    type: {
                                        type: 'STRING',
                                        description: 'Loại thao tác: click, type, press, wait, scroll, extract, dismiss_modals, hover, drag_and_drop, wait_selector, eval'
                                    },
                                    selector: {
                                        type: 'STRING',
                                        description: 'CSS selector của phần tử (ví dụ: a[href*="/gift"], button.btn-download)'
                                    },
                                    x: {
                                        type: 'NUMBER',
                                        description: 'Tọa độ X trên màn hình/canvas để click chuột hoặc di chuyển (cho Web Apps/Canvas)'
                                    },
                                    y: {
                                        type: 'NUMBER',
                                        description: 'Tọa độ Y trên màn hình/canvas để click chuột hoặc di chuyển (cho Web Apps/Canvas)'
                                    },
                                    text: {
                                        type: 'STRING',
                                        description: 'Nội dung chữ của nút/link cần click (ví dụ: "GIFT CARDS", "More ways to gift") hoặc chữ cần gõ nếu type=type'
                                    },
                                    key: {
                                        type: 'STRING',
                                        description: 'Phím cần gõ nếu type=press (ví dụ: "Enter", "Tab")'
                                    },
                                    findAfter: {
                                        type: 'STRING',
                                        description: 'Nếu type=extract: chuỗi mốc cần tìm để bóc tách đoạn văn hoặc từ ngữ ngay phía sau nó (ví dụ: "Amazon")'
                                    },
                                    waitMs: {
                                        type: 'NUMBER',
                                        description: 'Thời gian chờ (mili-giây) sau thao tác (mặc định 2000ms)'
                                    },
                                    distance: {
                                        type: 'NUMBER',
                                        description: 'Khoảng cách cuộn trang (pixels) nếu type=scroll'
                                    }
                                }
                            }
                        },
                        dismissModals: {
                            type: 'BOOLEAN',
                            description: 'Nếu true, tự động dọn dẹp các modal/backdrop/overlay chặn chuột trên các Web App phức tạp'
                        },
                        findAfter: {
                            type: 'STRING',
                            description: 'Chuỗi mốc cần tìm trên trang đích để tự động trích xuất các từ/đoạn văn bản ngay phía sau nó (ví dụ: "Amazon")'
                        },
                        includeSnapshot: {
                            type: 'BOOLEAN',
                            description: 'Nếu true, tự động trả về Accessibility Tree dạng YAML siêu rút gọn (tiết kiệm token)'
                        }
                    },
                    required: ['url']
                }
            },
            {
                name: 'BROWSER_ACTION',
                description: 'Thao tác trình duyệt ảo tương tác trực tiếp (Method 2: Accessibility Tree & Action Chaining): điều hướng, click nút/link theo chữ, cuộn trang, bóc tách từ ngữ sau từ khóa.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn website ban đầu'
                        },
                        actions: {
                            type: 'ARRAY',
                            description: 'Chuỗi thao tác giao diện tuần tự (click, scroll, wait, extract)',
                            items: {
                                type: 'OBJECT',
                                properties: {
                                    type: { type: 'STRING', description: 'click | type | scroll | wait | extract' },
                                    selector: { type: 'STRING', description: 'CSS selector (tùy chọn)' },
                                    text: { type: 'STRING', description: 'Chữ hiển thị trên nút/link cần click hoặc chữ cần nhập' },
                                    findAfter: { type: 'STRING', description: 'Từ khóa mốc cần lấy nội dung phía sau' },
                                    waitMs: { type: 'NUMBER', description: 'Thời gian chờ (ms)' },
                                    distance: { type: 'NUMBER', description: 'Khoảng cách cuộn (px)' }
                                }
                            }
                        },
                        findAfter: {
                            type: 'STRING',
                            description: 'Từ khóa mốc trên trang để lấy từ/đoạn văn bản ngay phía sau'
                        },
                        includeSnapshot: {
                            type: 'BOOLEAN',
                            description: 'Lấy cây Accessibility Tree rút gọn'
                        }
                    },
                    required: ['url']
                }
            },
            {
                name: 'REQUEST_CREDENTIALS',
                description: 'Yêu cầu người dùng cung cấp thông tin xác thực hoặc Cookie khi phát hiện dịch vụ hoặc Web App (ví dụ CapCut, Canva, Upwork, Facebook) chưa có phiên đăng nhập trong CookieVault.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        domain: {
                            type: 'STRING',
                            description: 'Tên miền hoặc dịch vụ cần thông tin xác thực (ví dụ: capcut.com, canva.com).'
                        },
                        reason: {
                            type: 'STRING',
                            description: 'Lý do tác nhân cần quyền truy cập vào tài nguyên này.'
                        }
                    },
                    required: ['domain']
                }
            },
            {
                name: 'RUN_CMD',
                description: 'Thực thi lệnh hệ thống an toàn (node, python, npm, git, yt-dlp, dir...). Dùng để chạy script Python, tải video media bằng yt-dlp, cài gói hoặc kiểm thử.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        command: {
                            type: 'STRING',
                            description: 'Câu lệnh cần thực thi (ví dụ: python script.py, yt-dlp URL, node test.js)'
                        }
                    },
                    required: ['command']
                }
            },
            {
                name: 'SEND_EMAIL',
                description: 'Gửi email ra bên ngoài tới người nhận. (Yêu cầu xác nhận HITL từ người dùng trước khi gửi).',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        to: { type: 'STRING', description: 'Địa chỉ email người nhận' },
                        subject: { type: 'STRING', description: 'Tiêu đề email' },
                        body: { type: 'STRING', description: 'Nội dung email' }
                    },
                    required: ['to', 'subject', 'body']
                }
            },
            {
                name: 'DELETE_FILE',
                description: 'Xóa vĩnh viễn một tệp trên hệ thống. (Yêu cầu xác nhận HITL từ người dùng trước khi thực thi).',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        path: { type: 'STRING', description: 'Đường dẫn tệp cần xóa' }
                    },
                    required: ['path']
                }
            },
            {
                name: 'SEARCH_EXPERIENCE',
                description: 'Tìm kiếm các bài học kinh nghiệm, giải pháp và cách giải quyết bài toán đã tích lũy trong quá khứ.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        query: {
                            type: 'STRING',
                            description: 'Vấn đề hoặc từ khóa cần tra cứu trong trí nhớ dài hạn'
                        }
                    },
                    required: ['query']
                }
            },
            {
                name: 'SAVE_EXPERIENCE',
                description: 'Lưu bài học kinh nghiệm mới vào bộ não trí nhớ dài hạn của AI để tự tiến hóa.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        task: { type: 'STRING', description: 'Nhiệm vụ hoặc đề bài' },
                        problem: { type: 'STRING', description: 'Thử thách hoặc khó khăn gặp phải' },
                        solution: { type: 'STRING', description: 'Cách giải quyết thành công' },
                        takeaway: { type: 'STRING', description: 'Bài học đúc kết cốt lõi' },
                        tags: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Các thẻ phân loại' }
                    },
                    required: ['problem', 'solution']
                }
            },
            {
                name: 'RUN_CODE',
                description: 'Thực thi mã nguồn Python hoặc JavaScript trong môi trường Sandbox an toàn. Dùng Python cho phân tích dữ liệu pandas/openpyxl, tính toán số học chính xác, bóc tách cấu trúc file hoặc thuật toán phức tạp. Hỗ trợ sẵn helper giải mã màu ô Excel (kể cả Theme Color + Tint): "from utils.excel_color_helper import get_cell_color_hex; color = get_cell_color_hex(cell, wb)" trả về mã hex 6 ký tự.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        code: {
                            type: 'STRING',
                            description: 'Đoạn mã Python hoặc JavaScript cần thực thi'
                        },
                        language: {
                            type: 'STRING',
                            description: 'Ngôn ngữ thực thi: "python" (mặc định ưu tiên cho xử lý số liệu, bảng tính, toán học) hoặc "javascript"'
                        },
                        timeout: {
                            type: 'NUMBER',
                            description: 'Thời gian tối đa (ms, mặc định: 10000)'
                        }
                    },
                    required: ['code']
                }
            },
            {
                name: 'INSPECT_SPREADSHEET',
                description: 'Bóc tách chuyên sâu file bảng tính Excel (.xlsx, .csv). Đọc danh sách toàn bộ sheet, cấu trúc hàng cột, đọc mã màu HEX/RGB ô (fill color), công thức, thống kê sum/mean toàn bộ sheet hoặc tìm kiếm text.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn tới file Excel hoặc CSV'
                        },
                        action: {
                            type: 'STRING',
                            description: 'Hành động: "summary" (tổng quan), "cell_style" (soi chi tiết màu/style 1 ô), "search_color" (tìm tất cả ô có màu nền), "aggregate" (thống kê 1 cột), "aggregate_all_sheets" (cộng dồn toàn bộ các sheet), "search_text" (tìm từ khóa trên mọi sheet)'
                        },
                        sheetName: {
                            type: 'STRING',
                            description: 'Tên sheet cụ thể (nếu bỏ trống lấy sheet đầu hoặc toàn bộ)'
                        },
                        targetCell: {
                            type: 'STRING',
                            description: 'Tọa độ ô cần soi style/màu (ví dụ: "A1", "B4")'
                        },
                        column: {
                            type: 'STRING',
                            description: 'Tên cột cần tính tổng/thống kê (ví dụ: "Total Sales", "Burgers")'
                        },
                        searchTerm: {
                            type: 'STRING',
                            description: 'Từ khóa cần tìm kiếm trên toàn bộ các sheet'
                        }
                    },
                    required: ['filePath']
                }
            },
            {
                name: 'INSPECT_DOCUMENT',
                description: 'Bóc tách tài liệu văn bản & bài thuyết trình chuyên sâu (hỗ trợ .pdf, .pptx, .docx). Cho phép đếm chính xác số trang/slide, tìm kiếm từ khóa xuất hiện ở những trang/slide nào, trích xuất văn bản từng trang/slide hoặc toàn bộ bài thuyết trình (all_slides/all_pages).',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn tới file tài liệu (PDF, PPTX, DOCX)'
                        },
                        action: {
                            type: 'STRING',
                            description: 'Hành động: "summary" (tổng quan), "page_count" hoặc "slide_count" (đếm số trang/slide), "search_keyword" (tìm từ khóa ở các trang/slide), "extract_page" hoặc "extract_slide" (trích xuất 1 trang/slide), "all_slides" hoặc "all_pages" (trích xuất toàn bộ), "render_pages" (kết xuất trang PDF sang PNG để đọc biểu đồ/ảnh bằng ANALYZE_IMAGE)'
                        },
                        keyword: {
                            type: 'STRING',
                            description: 'Từ khóa cần tìm kiếm trong các trang hoặc slide'
                        },
                        page: {
                            type: 'INTEGER',
                            description: 'Số thứ tự trang hoặc slide cần trích xuất (bắt đầu từ 1)'
                        }
                    },
                    required: ['filePath']
                }
            },
            {
                name: 'GET_MEDIA_TRANSCRIPT',
                description: 'Xem và nghe trực tiếp video YouTube (Native Multimodal Vision + Audio + Phụ đề/Transcript). Khi truyền URL YouTube cùng câu hỏi/từ khóa (query), hệ thống vừa trích xuất phụ đề vừa tự động xem toàn bộ hình ảnh, đếm đối tượng, đọc chữ trên màn hình và nghe lời thoại trong video mà không cần tải file nặng.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn video YouTube (URL) hoặc mã Video ID'
                        },
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn file âm thanh cục bộ (nếu không dùng URL)'
                        },
                        query: {
                            type: 'STRING',
                            description: 'Câu hỏi hoặc từ khóa cần tìm trong lời thoại để lấy mốc thời gian và câu phản hồi tiếp theo'
                        }
                    }
                }
            },
            {
                name: 'EXTRACT_VIDEO_FRAMES',
                description: 'Trích xuất các khung hình (frames) từ video (YouTube hoặc file video MP4/MOV cục bộ) tại các mốc thời gian cụ thể thành file ảnh PNG để kiểm chứng thị giác và đếm đối tượng.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn video YouTube (URL)'
                        },
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn file video cục bộ'
                        },
                        timestamps: {
                            type: 'ARRAY',
                            items: { type: 'NUMBER' },
                            description: 'Danh sách mốc thời gian giây cần chụp ảnh (ví dụ: [5, 10, 25])'
                        },
                        maxFrames: {
                            type: 'NUMBER',
                            description: 'Số khung hình tối đa cần trích xuất (mặc định: 5)'
                        }
                    }
                }
            },
            {
                name: 'ANALYZE_IMAGE',
                description: 'Phân tích thị giác chuyên sâu (Vision / OCR) cho file ảnh cục bộ hoặc URL ảnh https:// (.png, .jpg, .webp). Đọc chữ, trích xuất danh sách phân số, bảng biểu, nhận diện loài động vật hoặc đếm số lượng chi tiết xuất hiện trong ảnh.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        filePath: {
                            type: 'STRING',
                            description: 'Đường dẫn file ảnh cục bộ (hoặc URL https://)'
                        },
                        url: {
                            type: 'STRING',
                            description: 'Đường dẫn URL ảnh https:// từ trang web/API bảo tàng'
                        },
                        prompt: {
                            type: 'STRING',
                            description: 'Câu hỏi hoặc chỉ thị cụ thể cho Vision Model (ví dụ: "Liệt kê tất cả phân số theo thứ tự xuất hiện", "Đếm số tượng có bàn tay lộ rõ")'
                        }
                    }
                }
            }
        ];

        // Merge MCP tools into unified registry
        if (this.mcpClientManager) {
            const mcpTools = this.mcpClientManager.getToolDefinitions();
            if (Array.isArray(mcpTools) && mcpTools.length > 0) {
                nativeTools.push(...mcpTools);
            }
        }

        return nativeTools;
    }

    /**
     * Khởi tạo và tự động khám phá công cụ MCP từ cấu hình
     */
    async initMCP() {
        if (this.mcpClientManager && typeof this.mcpClientManager.discoverTools === 'function') {
            try {
                const tools = await this.mcpClientManager.discoverTools();
                console.log(`🔌 [ToolExecutor] MCP Client Manager initialized (${tools?.length || 0} tools discovered)`);
                return tools;
            } catch (err) {
                console.warn('⚠️ [ToolExecutor] MCP discovery error:', err.message);
                return [];
            }
        }
        return [];
    }

    /**
     * Tool classification helpers
     */
    isReadOnly(toolName) {
        const clean = this._normalizeToolName(toolName);
        if (this.mcpClientManager && (this.mcpClientManager.isMCPTool(clean) || this.mcpClientManager.isMCPTool(toolName))) {
            return true;
        }
        return this.toolCategories.readonly.includes(clean) || this.toolCategories.readonly.includes(toolName);
    }

    isWrite(toolName) {
        const clean = this._normalizeToolName(toolName);
        return this.toolCategories.write.includes(clean) || this.toolCategories.write.includes(toolName);
    }

    isHeavy(toolName) {
        const clean = this._normalizeToolName(toolName);
        return this.toolCategories.heavy.includes(clean) || this.toolCategories.heavy.includes(toolName);
    }

    isRetryable(error) {
        const retryablePatterns = [
            /timeout/i,
            /ECONNRESET/i,
            /ETIMEDOUT/i,
            /429/,
            /503/,
            /502/
        ];

        return retryablePatterns.some(pattern => pattern.test(error.message));
    }

    /**
     * Generate cache key
     */
    getCacheKey(toolName, args) {
        return `${toolName}:${JSON.stringify(args)}`;
    }

    /**
     * Unwrap Promise.allSettled results
     */
    unwrapSettled(results) {
        return results.map((r, idx) => {
            if (r.status === 'fulfilled') {
                return r.value;
            } else {
                return {
                    tool: `unknown_${idx}`,
                    success: false,
                    error: r.reason?.message || 'Unknown error'
                };
            }
        });
    }

    /**
     * Clear execution cache
     */
    clearCache() {
        this.executionCache.clear();
    }

    /**
     * Get cache statistics
     */
    getCacheStats() {
        return {
            size: this.executionCache.size,
            keys: Array.from(this.executionCache.keys())
        };
    }
}

module.exports = { ToolExecutor };
