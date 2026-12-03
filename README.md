# 🚀 CYBER AGENT PRO V10.1 — AUTONOMOUS META-LEARNING & HARNESS² ENGINE

> **Autonomous Multi-Agent & Recursive Self-Optimization Platform (`Cyber Agent Pro V10.1`) combining Adaptive ReAct/CodeAct execution, hierarchical StateGraph orchestration, multi-axis adversarial evidence verification, and a closed-loop Harness² Meta-Learning Optimization Engine.**

[![Node.js](https://img.shields.io/badge/Node.js-v18+-green.svg)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-v5.x-blue.svg)](https://expressjs.com/)
[![Gemini](https://img.shields.io/badge/AI-Google%20Gemini%203.x-8E75C2.svg)](https://ai.google.dev/)
[![Architecture](https://img.shields.io/badge/Architecture-Adaptive%20%2B%20StateGraph%20%2B%20Harness%C2%B2-00ffff.svg)](#-2-kiến-trúc-hệ-thống-v101)
[![Suites](https://img.shields.io/badge/Test%20Suites-37%20Suites-success.svg)](#-6-kiểm-thử-tự-động--benchmark)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](https://opensource.org/licenses/ISC)

---

## 📖 1. Giới thiệu tổng quan

**Cyber Agent Pro V10.1** nâng cấp toàn diện hệ thống từ nền tảng đa tác nhân thực thi nhiệm vụ lên kiến trúc **Autonomous Meta-Learning Agent** đạt 3 cấp độ năng lực:

1. **Autonomous Execution**: Lập kế hoạch thích ứng (`AdaptivePlanner`), vòng lặp ReAct/CodeAct + Verification (`AdaptiveLoop` + `StateGraph`), điều phối công cụ đa luồng (`ToolExecutor`), và định tuyến mô hình chống nghẽn quota (`ModelRouter`).
2. **Experience Learning**: Tích lũy và tiến hóa tri thức thực thi (`memory/experiences.json`, `agents/SkillLibrary.js`) tách biệt hoàn toàn khỏi bộ nhớ tự tối ưu Harness² (`memory/harness/`).
3. **Recursive Self-Optimization (Harness²)**: Tự động ghi nhận execution trace với trạng thái xác minh tường minh (`VERIFIED | FAILED | UNKNOWN | NOT_REQUIRED`), phân tích thiếu hụt, đề xuất cấu hình cải tiến qua LLM (`HarnessProposer`), thử nghiệm công bằng cô lập cùng mô hình ghim (`HarnessProbeRunner`), ghép tối ưu Pareto (`HarnessComposer`), đánh giá bằng chứng 7 trục (`EvidenceQualityAssessor` + `HarnessEvaluator`), chọn lọc và rollback phiên bản an toàn (`HarnessAdoptionManager` + `HarnessRegistry`), và ghi nhận bài học dài hạn (`HarnessReflection`).

---

## 🏛️ 2. Kiến trúc Hệ thống V10.1

```mermaid
flowchart TD
    User([👤 User / REST API / Benchmark]) --> Routes[🌐 Express Routes: /api/v2/* & /api/harness/*]
    Routes --> Orch[🎯 AgentOrchestrator]

    subgraph Execution [⚡ Autonomous Execution Layer]
        Orch -->|Load Active Overlay| Registry[(📦 HarnessRegistry)]
        Orch --> Planner[📋 AdaptivePlanner]
        Planner --> Loop[🔄 AdaptiveLoop & StateGraph]
        Loop --> Router[🚦 ModelRouter & Quota Guard]
        Loop --> Tools[🛠️ ToolExecutor: RUN_CODE, READ_URL, WEB_SEARCH, WRITE_FILE, Browser, MCP]
        Tools --> Synth[📝 FinalSynthesis]
    end

    subgraph Verification [🛡️ Truth & Evidence Layer]
        Synth --> Contract[📜 UniversalGoalContract & OutputValidator]
        Contract --> Verifier[🔬 IndependentVerifier]
        Verifier --> Evidence[📐 7-Axis EvidenceQualityAssessor]
    end

    subgraph Harness2 [🧬 Harness² Recursive Meta-Learning Engine]
        Orch -->|Record Execution Trace| Collector[📊 ExecutionTraceCollector]
        Collector --> Policy[🎛️ HarnessTriggerPolicy]
        Policy -->|Trigger Background Job| Scheduler[⏳ BackgroundOptimizationScheduler]
        Scheduler --> Proposer[💡 HarnessProposer: Dynamic LLM + INV/DOM]
        Proposer --> Probe[⚖️ HarnessProbeRunner: StrictPin + Interleaved Order]
        Probe --> Compose[🧬 HarnessComposer: Pareto Synthesis]
        Compose --> Eval[📈 HarnessEvaluator: Weighted Score + Security Gate]
        Eval --> Adopt[✅ HarnessAdoptionManager & Rollback]
        Adopt -->|Update Active Snapshot| Registry
        Adopt --> Reflect[🪞 HarnessReflection]
        Orch --> Budget[💰 TokenBudgetManager]
    end

    Adopt -->|Next Request Auto-Injected| Orch
```

### 8 Thành phần tối ưu được kiểm soát trong `HarnessRegistry`
Hệ thống cho phép thử nghiệm có kiểm soát (phiên bản hóa, checksum SHA-256, lịch sử diff và rollback tức thì) trên:
1. `systemPrompts`
2. `guardrails` *(chặn tuyệt đối thao tác tắt auth, path guard, SSRF, HITL hoặc lộ secrets)*
3. `memoryPolicies`
4. `toolGuidance`
5. `subagentConfigs`
6. `skills`
7. `scripts`
8. `pluginMcpConfigs`

---

## 📁 3. Cấu trúc Thư mục Dự án

```text
AI agent/
├── core/
│   ├── harness/                         # 🧬 HARNESS² META-LEARNING ENGINE (V10.1)
│   │   ├── index.js                     # Barrel export công khai (0 circular dependencies)
│   │   ├── HarnessOptimizer.js          # Đóng vòng Propose -> Probe -> Compose -> Eval -> Adopt -> Reflect
│   │   ├── HarnessProposer.js           # Dynamic LLM Proposer (scrubber bí mật/đáp án) + INV/DOM
│   │   ├── HarnessProbeRunner.js        # Thực nghiệm cô lập, xen kẽ thứ tự, ghim model công bằng
│   │   ├── HarnessComposer.js           # Ghép cấu hình Pareto tránh phình token
│   │   ├── HarnessEvaluator.js          # Chấm điểm 6 chiều & cổng loại trừ bảo mật
│   │   ├── EvidenceQualityAssessor.js   # Kiểm chứng 7 trục: claim extraction, entailment, citation, mâu thuẫn, thời gian
│   │   ├── HarnessAdoptionManager.js    # Nghiệm thu đa mục tiêu Pareto & ngưỡng chống suy giảm
│   │   ├── HarnessRegistry.js           # Quản lý phiên bản, checksum & rollback an toàn
│   │   ├── HarnessReflection.js         # Lưu bài học tiến hóa & cách ly phiên bản lỗi
│   │   ├── HarnessLifecycle.js          # TraceCollector, TriggerPolicy, StateManager, Scheduler, Process Lock
│   │   ├── ExperimentResourceController.js # Giám sát sức khỏe Quota, Retry & Invalidation Fairness
│   │   └── TokenBudgetManager.js        # Tách bạch chi phí Execution / Verification / Optimization / Benchmark
│   └── orchestrator/                    # ⚡ CORE ADAPTIVE EXECUTION MODULES
│       ├── AdaptiveLoop.js              # Vòng lặp ReAct/CodeAct + Best-of-2/3 Consensus + Judge
│       ├── FinalSynthesis.js            # Tổng hợp câu trả lời bám sát bằng chứng
│       ├── ContextCompactor.js          # Nén ngữ cảnh giữ dữ kiện chính
│       └── MediaIngestion.js            # Tiền xử lý tệp đính kèm đa phương thức
│
├── agents/                              # 🤖 MULTI-AGENT CORE & VERIFICATION
│   ├── AgentOrchestrator.js             # Điều phối chính, tích hợp Harness² overlay & trace hook
│   ├── IndependentVerifier.js           # Kiểm chứng vật lý & gọi EvidenceQualityAssessor
│   ├── ModelRouter.js                   # Định tuyến Gemini pool, cooldown 429, fallback an toàn
│   ├── ToolExecutor.js                  # Thực thi công cụ & MCP
│   ├── AdaptivePlanner.js               # Phân tích độ phức tạp & ngân sách bước
│   ├── StateGraph.js                    # Đồ thị trạng thái có checkpoint
│   ├── SkillLibrary.js                  # Kho kỹ năng thủ tục thực thi
│   ├── CheckpointManager.js             # Lưu/phục hồi trạng thái tác vụ
│   ├── GeminiGrounding.js               # Tìm kiếm kiểm chứng Google Grounding
│   └── ...
│
├── routes/                              # 🌐 MODULAR EXPRESS API ROUTES
│   ├── agent.js                         # /api/v2/* & /api/harness/* endpoints
│   ├── memory.js                        # CRUD & tìm kiếm kinh nghiệm thực thi (cross-process lock)
│   ├── files.js / web.js / media.js / tasks.js / ai_studio.js
│
├── services/                            # 🔧 RUNTIME CONTEXT & SEARCH ADAPTERS
│   ├── server_context.js                # Khởi tạo singleton orchestrator, path safety & lifecycle hooks
│   ├── search_adapter.js / web_reader.js / llm_client.js / session_memory.js
│
├── utils/                               # 🛠️ BẢO MẬT & BỘ XỬ LÝ TỆP CHUYÊN DỤNG
│   ├── UniversalGoalContract.js / UniversalOutputValidator.js / pathSafety.js / mutex.js / rateLimiter.js
│
├── scripts/                             # 🚀 LIVE BENCHMARK RUNNERS
│   ├── run_v10_system_benchmark.js      # Benchmark 8 nhóm Unseen Holdout (Baseline v1.0.0 vs Adopted)
│   └── run_harness2_live_benchmark.js
│
├── benchmarks/gaia/                     # 🎯 GAIA DEV / VALIDATION / HOLDOUT BENCHMARK FRAMEWORK
│   ├── runner/scoring.py                # Official GAIA scorer (bất biến)
│   ├── runner/gaia_v10_split_and_eval.py # Chia split sạch & phân loại lỗi tự động
│   └── results/                         # Báo cáo JSON kết quả thực nghiệm
│
├── memory/
│   ├── experiences.json                 # Kho kinh nghiệm thực thi
│   └── harness/                         # Bộ nhớ Harness² (registry, jobs, traces, reflections, token ledger)
│
├── tests/                               # 🧪 36 BỘ KIỂM THỬ TỰ ĐỘNG
│   ├── run_all_tests.js                 # Trình chạy toàn bộ 36 suites
│   ├── test_v90_harness2_optimization.js
│   ├── test_v10_meta_learning_suite.js
│   └── test_v10_1_integration_validation.js
│
├── server.js                            # Express Bootstrap + Startup Job Recovery + Graceful Shutdown
├── package.json                         # Version 10.1.0 & scripts
└── .env.example                         # Mẫu cấu hình biến môi trường
```

---

## ⚡ 4. Hướng dẫn Cài đặt & Khởi chạy

### Yêu cầu hệ thống
- **Node.js** `>= 18.0` (đã kiểm thử trên Node `v22.x`)
- **Python** `>= 3.10` (cho `RUN_CODE`, extractor và bộ chấm GAIA `scoring.py`)
- **Google Gemini API Key**

### Cài đặt & Cấu hình
```bash
npm install
copy .env.example .env
```

Các biến môi trường quan trọng trong `.env`:
- `PORT`: Cổng HTTP server (mặc định `3000`).
- `GEMINI_API_KEY` *(bắt buộc)* & `GEMINI_API_KEYS` *(tùy chọn, phân tách bằng dấu phẩy cho rotation pool)*.
- `GEMINI_MODEL` / `GEMINI_MODEL_FAST`: Model mặc định và model nhanh (`gemini-3.5-flash`, `gemini-3.5-flash-lite`).
- `HARNESS2_AUTO_OPTIMIZE`: Đặt `true` để tự động kích hoạt tối ưu Harness² nền sau trace đạt điều kiện.
- `TTS_PROVIDER`: Luôn đặt `google` khi chạy test/benchmark để không tiêu tốn credit ElevenLabs.
- `AGENT_SECRET_KEY`: Bật xác thực API (nếu để trống, máy chủ chỉ nhận kết nối localhost).

### Khởi động
```bash
npm start
# Kiểm tra cú pháp:
npm run check
```

---

## 🌐 5. API Endpoints Chính (`/api/v2/*` & `/api/harness/*`)

| Endpoint | Phương thức | Chức năng |
|---|---|---|
| `/api/v2/execute` | `POST` | Thực thi tác vụ qua `AgentOrchestrator` (hỗ trợ adaptive loop, session, HITL) |
| `/api/v2/stats` | `GET` | Trạng thái orchestrator, cache, tools và danh sách agent |
| `/api/harness/status` | `GET` | Trạng thái tổng thể HarnessOptimizer, phiên bản active & lịch sử quyết định |
| `/api/harness/registry` | `GET` | Danh sách phiên bản Harness² và snapshot đang kích hoạt |
| `/api/harness/jobs` | `GET` | Danh sách các background optimization jobs & scheduler status |
| `/api/harness/optimize` | `POST` | Kích hoạt chu trình Propose → Probe → Compose → Adopt (nền hoặc đồng bộ) |
| `/api/harness/cost-report` | `GET` | Báo cáo tách bạch token/chi phí (`execution`, `verification`, `optimization`, `reflection`, `benchmark`) |
| `/api/harness/health` | `GET` | Trạng thái quota pool & điều kiện chạy background optimization |
| `/api/harness/lessons` | `GET` | Các bài học tiến hóa đã lưu trong `HarnessReflection` |
| `/api/harness/rollback` | `POST` | Rollback khẩn cấp về phiên bản Harness² an toàn trước đó |
| `/api/evolution/status` | `GET` | Trạng thái vòng tiến hóa khép kín Level 7 (`UnifiedMemory`, `MetaLearning`, `WorkManager`) |
| `/api/evolution/memory` | `GET` | Truy xuất tri thức liên kết 6 tầng (`Episodic`, `Semantic`, `Procedural`, `RelationshipGraph`) |
| `/api/evolution/tools` | `GET` | Hồ sơ độ tin cậy công cụ (`ToolMemory`, tỷ lệ thành công & `isStale`) |
| `/api/evolution/works` | `GET` | Theo dõi vòng đời công việc, heartbeat & xung đột subagent (`AgentWorkManager`) |
| `/api/evolution/works/:workId/cancel` | `POST` | Hủy dây chuyền công việc lỗi thời kèm cascade sub-tasks |
| `/api/evolution/meta-learning` | `GET` | Các nguyên lý tổng quát hóa xuyên miền (`transfer_principles`) & thống kê chiến lược |
| `/api/evolution/audit-logs` | `GET` | Nhật ký kiểm toán bảo mật append-only (`SecurityGovernance`) |

---

## 🧪 6. Kiểm thử Tự động & Benchmark

> **Lưu ý tiết kiệm quota:** Luôn đặt `TTS_PROVIDER=google` trước khi chạy test hoặc benchmark.

```bash
# Chạy toàn bộ 37 bộ test suites tự động:
npm test

# Chạy riêng bộ V10.1 Integration & Validation (P0-P4) và Level 7 Evolution (Suite 37):
npm run test:v10.1
npm run test:level7

# Chạy 14-Category x 5-Stage Controlled Ablation (140 holdout trials) & Live Gemini Validation:
npm run benchmark:level7
npm run benchmark:level7-live

# Chạy live benchmark 8 nhóm Unseen Holdout (Baseline vs Adopted):
npm run benchmark:v10

# Tổng hợp kết quả GAIA theo Dev / Validation / Holdout bằng scoring.py chính thức:
npm run eval:gaia
```

### Tóm tắt Thực nghiệm Ghi nhận Trực tiếp (V10.1 & Level 7 Evolution)
1. **Level 7 Controlled 14-Category x 5-Stage Ablation (`benchmarks/gaia/results/level7_14group_ablation_report.json` — `140` holdout trials trên môi trường tool cục bộ tiêm lỗi có kiểm soát)**:
   - **Stage 1 (Pre-Upgrade Fast Baseline)**: TaskSuccess `0%`, VerifiedSuccess `0%`, Evidence `27.1`, MemoryReuse `0%`, FalseSuccess `2`.
   - **Stage 2 (Adaptive + 4-State Verify, NO Memory/NCL/Recovery/Harness²)**: TaskSuccess `35.7%`, VerifiedSuccess `35.7%`, Evidence `66.5`, ToolOk `88.9%`, Recovery `33.3%`, Cost/Success `$0.002544`.
   - **Stage 3 (+ 6-Layer Memory + NCL + MetaLearning + ToolRecovery, NO Harness²)**: TaskSuccess `92.9%`, VerifiedSuccess `92.9%`, Evidence `88.0`, ToolOk `95.8%`, Recovery `100%`, MemoryReuse `100%`, CrossTaskTransfer `100%`.
   - **Stage 4 (+ Harness² Validation-Adopted Overlay, NO Level 7 Memory)**: TaskSuccess `78.6%`, VerifiedSuccess `78.6%`, Evidence `83.3`, Recovery `33.3%`, MemoryReuse `0%`.
   - **Stage 5 (Full Integrated Level 7 System)**: TaskSuccess **`100%`**, VerifiedSuccess **`100%`**, Evidence **`91.4`**, ToolOk **`95.8%`**, Recovery **`100%`**, Transfer **`100%`**, MemoryReuse **`100%`**, Regression **`0%`**, Cost/Success **`$0.001072`**.
2. **Live Google Gemini API Paired Validation (`benchmarks/gaia/results/level7_live_validation_report.json` — `gemini-3.5-flash-lite` pinned, `4` unseen live tasks)**:
   - **Baseline**: `4/4` raw pass, **`1/4` (`25.0%`)** `evidenceVerified`, mean evidence score `0.5508`, `214,786` tokens (`$0.02841`). *(Lưu ý: `gemini-3.5-flash` trả `503` khi preflight và 1 tác vụ web Baseline gặp `503` tạm thời được khôi phục)*.
   - **Level 7**: `4/4` raw pass, **`3/4` (`75.0%`)** `evidenceVerified`, mean evidence score **`0.8024`**, `173,585` tokens (**-19.2%**), **`$0.022896`**, kích hoạt hồi tưởng/chuyển giao liên miền trên **`3/4`** tác vụ.
3. **Unseen 8-Category System Holdout (`benchmarks/gaia/results/v10_system_benchmark_report.json`)** trên cùng mô hình ghim **`gemini-3.5-flash-lite`** (`ModelDrift=0`, `Status=VALID`):
   - **Baseline (`v1.0.0`)**: Weighted Score `62.3101`, Pass Rate `50.0%` (`4/8`), Evidence Score `0.5045`, Avg Latency `20,854 ms`, Tokens `198,721` *(ghi chú minh bạch: `1/8` task baseline — `holdout_06` — chạm giới hạn 429; `InfraSpread=0.125`)*.
   - **Adopted Candidate (`v1.0.2` — `cand_inv_rigor`)**: Weighted Score **`80.0857`** (`+17.7756`), Pass Rate **`87.5%`** (`+37.5%`), Evidence Score **`0.6799`**, Avg Latency `18,393 ms`, Tokens **`164,169`** (`0.8261x`, giảm 17.4% token).
   - **Chi phí đo tách biệt (`TokenBudgetManager`)**: `$0.072737` cho 30 lượt benchmark probe và `$0.056471` cho pha tối ưu.
4. **GAIA Stored Baselines Split (`gaia_v10_split_and_eval.py`)**:
   - **Level 2 (`86` tasks)**: First-Attempt `63.95%` (`55/86`), Final Verified `90.7%` (`78/86`) — Holdout (`23` tasks): `82.61%`.
   - **Level 3 (`26` tasks)**: First-Attempt `26.92%` (`7/26`), Final Verified `42.31%` (`11/26`) — Holdout (`7` tasks): `42.86%`.

---

## 🛡️ 7. An toàn & Toàn vẹn Kiến trúc
- **Bất biến bảo mật HarnessRegistry**: Tự động chặn mọi proposal tắt auth/path guard/SSRF/HITL, chèn `eval`/`child_process`, sửa `scoring.py` hay làm lộ secrets.
- **Khóa đồng bộ & Phục hồi Crash**: `withProcessFileLock` chống race condition khi chạy đa tiến trình; `recoverInterruptedJobs()` tự động nối lại optimization job dở dang sau khi server khởi động lại.
- **Giấy phép**: ISC License.
