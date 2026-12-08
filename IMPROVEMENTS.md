# CYBER AGENT PRO v6 — BÁO CÁO CẢI TIẾN & KIỂM CHỨNG THỰC TẾ

- **Baseline commit:** `377dadd` (nhánh `main`, repo `namoktin/AI-agent`)
- **Môi trường kiểm thử live:** `gemini-3.5-flash-lite` (weak-model mode), `TTS_PROVIDER=google` (0 lần gọi ElevenLabs), Node.js `v22.21.0`, OS `win32`
- **Bằng chứng thô:** `benchmarks/v6_live_verification_results.json` và script tái lập `scripts/run_v6_live_verification.js`

---

## 1. Tổng hợp 7 lỗi đã sửa & Danh sách file mã nguồn thay đổi

### Mục 1 — Giữ nguyên ACAE + Harness² và sửa nguyên nhân Suite 51 fail 2/5 trên Linux (Test A/B/D `BLOCKED`)
- **Nguyên nhân gốc đã truy vết:**
  1. `DependencyManager.inspectEnvironment()` trong `core/capability/CapabilitySandbox.js` hardcode probe lệnh `'python'` (không tồn tại trên nhiều bản Linux chỉ có `'python3'`). Khi `cmds.python === false`, `CapabilityGapDetector` gán `DEPENDENCY_GAP` → `REQUEST_USER_APPROVAL` → trả trạng thái **`BLOCKED`** cho mọi skill Python (`video-creation` ở Test A/B và `audio-narration` ở Test D), trong khi Test C & E dùng Node.js nên vẫn pass.
  2. `CapabilitySandbox.executeIsolated()`, `CapabilityEvaluator.js`, `routes/tasks.js` (`/api/run-code`) và `services/server_context.js` (`execSafeCommand`) đều hardcode `'python'` thay vì ưu tiên `'python3'` trên Linux/macOS.
  3. `AutonomousToolBuilder.js` (blueprint `video-creation`) dùng ký tự non-ASCII `—` trong `ImageDraw.text()` (có thể gây `UnicodeEncodeError` với font bitmap mặc định của Pillow trên Linux) và chỉ dùng `-c:v libx264` không có fallback `mpeg4` nếu bản FFmpeg Linux không biên dịch `libx264`.
  4. `services/server_context.js` fallback `GEMINI_OUTPUT_DIR` tới đường dẫn Windows `'C:\\Users\\Nam\\Desktop\\gemini'` trên mọi hệ điều hành.
- **File đã sửa:**
  - `core/capability/CapabilitySandbox.js` (`resolvePythonBinary()`, `getPythonBinary()`, probe `python3`/`python` tự động, chấp nhận `python3` và `ffmpeg` fallback cho `ffprobe`)
  - `core/capability/index.js` (export `resolvePythonBinary`)
  - `core/capability/CapabilityGapDetector.js` (chấp nhận `python3` cho yêu cầu `python`, `ffmpeg` fallback cho `ffprobe`)
  - `core/capability/CapabilityResearcherDesigner.js` (manifest chuẩn cho `video-creation`)
  - `core/capability/CapabilityEvaluator.js` (dùng `resolvePythonBinary()` / `getPythonBinary()`)
  - `core/capability/AutonomousToolBuilder.js` (ASCII-safe text cho Pillow, env Linux cho sub-skill, `-preset ultrafast` + fallback `mpeg4`)
  - `routes/tasks.js` (`python3` trên non-Windows cho `/api/run-code`)
  - `services/server_context.js` (map `python` → `python3` trên non-Windows trong `execSafeCommand`, fallback `OUTPUT_DIR` theo OS)

### Mục 2 — Fast-path câu hỏi kiến thức đơn giản (`< 100` prompt tokens, 1 LLM call)
- **Nguyên nhân gốc trước đó:** Câu `"What is the capital of France?"` đi qua toàn bộ `AgentOrchestrator` + developer system prompt (~4.557 tokens) + tool schemas + `AdaptiveLoop` + `FinalSynthesis` → tốn **9.756 prompt tokens** và **3 lần gọi LLM**.
- **Giải pháp:** Thêm bộ phân loại nghiêm ngặt `isSimpleKnowledgeQuestion()` (loại trừ câu hỏi code, file, URL, tin tức/dữ liệu thời gian thực, trợ lý cá nhân, đa bước) và nhánh `simple_fast_path` trong `agents/AgentOrchestrator.js` gọi trực tiếp `_callModelApi` đúng **1 lần**, prompt tối giản (`"Answer directly in one short sentence."`), không nạp tool schemas, bỏ qua `AdaptiveLoop` / consensus / verifier nặng.
- **File đã sửa:** `agents/AgentOrchestrator.js`

### Mục 3 — Sửa Verifier cho câu kiến thức & task code đã pass test
- **Nguyên nhân gốc trước đó:**
  - Câu kiến thức `"What is the capital of France?"` bị chấm `verificationStatus: UNKNOWN`, `evidenceScore: 0.673`, `evidenceVerified: false` vì không có citation ngoài.
  - Task code LRU Cache chạy test pass vẫn bị `verificationStatus: UNKNOWN`, `evidenceScore: 0.7654` do `EvidenceQualityAssessor` không công nhận kết quả pass của `RUN_CODE`/`RUN_CMD` làm bằng chứng sơ cấp và bị `termAudit` kéo tụt `claimEvidenceAlignment`.
- **Giải pháp:**
  - `core/evolution/SelfEvolutionLoop.js`: câu trả lời `simple_fast_path` (hoặc `fast` không yêu cầu evidence, 0 mâu thuẫn, 0 citation ảo) trả `verificationStatus = 'NOT_REQUIRED'`, `evidenceVerified = true`.
  - `core/harness/EvidenceQualityAssessor.js`: với tác vụ `coding` có lượt chạy cuối `RUN_CODE`/`RUN_CMD` thành công (`exitCode === 0`, không có Traceback/AssertionError/FAIL) và không có URL giả/mâu thuẫn → công nhận là bằng chứng thực thi trực tiếp (`evidenceVerified = true`, `verificationStatus = 'VERIFIED'`).
- **File đã sửa:** `core/harness/EvidenceQualityAssessor.js`, `core/evolution/SelfEvolutionLoop.js`

### Mục 4 — Khóa model `FinalSynthesis` ở weak-model mode, giới hạn timeout 30s & xử lý client disconnect
- **Nguyên nhân gốc trước đó:** Khi chạy `gemini-3.5-flash-lite` mà không truyền cờ ẩn `strictPinnedModel`, `FinalSynthesis.js` vẫn duyệt `smartPool` (`gemini-3.6-flash`, `gemini-3-flash-preview`) trước với timeout `45s`/`600s` và tiếp tục retry ngay cả khi client đã ngắt kết nối.
- **Giải pháp:**
  - Tự động kích hoạt chế độ khóa pin khi `weakModelMode === true`, `strictPinnedModel === true`, `WEAK_MODEL_MODE === 'true'`, hoặc tên model khớp `/-lite\b/i` → đặt `smartPool = []`, **cấm gọi `gemini-3.6-flash` / `3-flash-preview`**, chỉ dùng đúng model đã pin.
  - Cap toàn bộ timeout tổng hợp xuống tối đa **`30.000ms` (30s)**.
  - Kiểm tra `externalSignal?.aborted` trước khi gọi API, trong vòng retry và trong `catch` → trả ngay tool output gốc (`clientAborted: true`), không retry synthesis.
  - Đồng bộ khóa weak-model cho `EmergencySynthesis` trong `AgentOrchestrator.js` và `runConsensusJudge` trong `AdaptiveLoop.js`.
- **File đã sửa:** `core/orchestrator/FinalSynthesis.js`, `agents/AgentOrchestrator.js`, `core/orchestrator/AdaptiveLoop.js`

### Mục 5 — Self-Debug Loop tối đa 3 lần, dùng `python3` trên Linux & thông điệp chuẩn khi chạm max-steps
- **Giải pháp:**
  - Thêm `detectLatestCodeTestFailure()` và vòng lặp **Stage A.5 Self-Debug Loop (tối đa 3 lần sửa)** trong `core/orchestrator/AdaptiveLoop.js`: khi lần chạy `RUN_CODE`/`RUN_CMD` cuối cùng còn fail, tự động gọi agent sửa file trên đĩa và chạy lại (kèm hướng dẫn dùng `python3` trên Linux/macOS); không đánh dấu hoàn tất sạch (`success: false`, `status: 'TESTS_FAILED'`) nếu sau 3 lần test vẫn fail.
  - Trong `agents/AgentOrchestrator.js`: khi chạm `MAX_TOOL_ITERATIONS` mà chưa có câu trả lời cuối cùng, trả chính xác chuỗi: `"Reached maximum steps without final answer."` (`status: 'MAX_STEPS_REACHED'`).
- **File đã sửa:** `core/orchestrator/AdaptiveLoop.js`, `agents/AgentOrchestrator.js`, `routes/tasks.js`, `services/server_context.js`

### Mục 6 — Chống bịa mã nguồn trong báo cáo (`FinalSynthesis` đọc file thật từ đĩa)
- **Giải pháp:** Thêm `collectVerifiedDiskFilesForSynthesis()` trong `core/orchestrator/FinalSynthesis.js`: trước khi tổng hợp báo cáo, tự động quét mọi tệp đã ghi/sửa (`WRITE_FILE`/`EDIT_FILE`/`CREATE_FILE`/`READ_FILE`), đọc nội dung thật trực tiếp từ đĩa (`fs.readFileSync`) across workspace/sandbox/`OUTPUT_DIR`, bơm block `[VERIFIED DISK FILE (READ_FILE GROUND TRUTH)]` kèm quy tắc bắt buộc trích nguyên văn từ đĩa, cấm viết lại khác file thật.
- **File đã sửa:** `core/orchestrator/FinalSynthesis.js`

### Mục 7 — Trợ lý cá nhân cục bộ (không cần API key) & trung thực tuyệt đối với Gmail / Lịch
- **Giải pháp:**
  - Tạo `core/assistant/PersonalAssistant.js` lưu trữ JSON nguyên tử tại `memory/personal_assistant/store.json`: quản lý **Tasks** (thêm/liệt kê/hoàn thành/xóa), **Notes** (thêm/tìm/xóa), **Reminders** (tạo/lọc đến hạn/tắt), và **Morning Briefing** tổng hợp hoàn toàn cục bộ (`0` LLM tokens).
  - Tích hợp router lệnh cục bộ vào `agents/AgentOrchestrator.js` và REST API `/api/assistant/{tasks,notes,reminders,briefing,integrations}` vào `routes/agent.js`.
  - Gmail / Google Calendar chỉ báo kết nối khi có OAuth token thật (`GMAIL_OAUTH_ACCESS_TOKEN` / `GOOGLE_CALENDAR_OAUTH_ACCESS_TOKEN`); nếu chưa có thì báo `NOT_CONNECTED_OAUTH_REQUIRED`, **tuyệt đối không bịa email hay sự kiện**.
- **File đã tạo/sửa:** `core/assistant/PersonalAssistant.js`, `agents/AgentOrchestrator.js`, `routes/agent.js`

---

## 2. Kết quả đo Before / After (Kiểm chứng thật)

### A. Automated Test Suites (`TTS_PROVIDER=google`)
| Bộ kiểm thử | Baseline `377dadd` | Bản v6 (đo thực tế) | Ghi chú |
|---|---:|---:|---|
| `node --check` (toàn bộ 17 file sửa/mới) | N/A | **17/17 PASS** | 0 lỗi cú pháp |
| V10.1 Integration Suite (`test_v10_1_integration_validation.js`) | 6/6 (mock) | **6/6 PASS** | Giữ nguyên, không sửa giảm test |
| Suite 50 (`test_phase13_recursive_harness_llm_proposer.js`) | 5/5 | **5/5 PASS** | Giữ nguyên `DynamicLLMProposer` + Pareto rollback |
| Suite 51 (`test_phase14_autonomous_capability_acquisition.js`) | 2/5 trên Linux (5/5 Win) | **5/5 PASS** (Win) + mô phỏng Linux `python3`-only PASS | Đã sửa nguyên nhân gốc `python`→`python3` gây `BLOCKED` |
| Suite 52 (`test_phase15_v6_fixes_and_assistant.js` — mới) | N/A | **6/6 PASS** | Kiểm tra đủ 7 mục v6 (bao gồm giả lập Linux không có `python`/`ffprobe`) |
| Toàn bộ hồi quy (`node tests/run_all_tests.js`) | 51/51 (296/296) | **52/52 suites (302/302 tests) PASS** | 0 regression |

### B. Kiểm thử Live `REAL_LLM` trên model yếu `gemini-3.5-flash-lite` (`TTS_PROVIDER=google`)

#### Bài 1: Câu hỏi đơn giản — `"What is the capital of France?"`
| Chỉ số | Trước (Baseline `377dadd`) | Sau (v6 Live Run 1 / Run 2) | Chênh lệch |
|---|---:|---:|---|
| Đáp án | Paris (đúng) | `"The capital of France is Paris."` (đúng) | Đúng |
| Mode thực thi | `adaptive_standard` | **`simple_fast_path`** | Bỏ qua pipeline nặng |
| `promptTokens` | `9.756` | **`15`** | **-99.85%** (đạt mục tiêu `<100`) |
| `totalTokens` | > 9.757 | **`22`** (`15` in + `7` out) | Giảm >440x |
| Số lần gọi LLM | `3` | **`1`** | Đạt mục tiêu 1 call |
| Model sử dụng | nhảy sang `gemini-3.6-flash` | **`gemini-3.5-flash-lite`** | Khóa pin chuẩn |
| Latency tổng | `9.630ms` (riêng synthesis) | **`6.371ms`** (Run 2) / `8.175ms` (Run 1) | Giảm, phần còn lại do RTT API |
| `qualityScore` | `94` | **`95`** | +1 |
| `verificationStatus` | `UNKNOWN` (`0.673`, `false`) | **`NOT_REQUIRED`** (`1.0`, `evidenceVerified: true`) | Hết đánh trượt oan |

#### Bài 2: Task code khó — `O(1) LRU Cache` (JavaScript + Unit Tests)
| Chỉ số | Trước (Baseline `377dadd`) | Sau (v6 Live Run 1) | Sau (v6 Live Run 2 — gặp 1x HTTP 503) |
|---|---:|---:|---:|
| Model sử dụng | nhảy sang `gemini-3.6-flash` (`16.746ms`) | **`gemini-3.5-flash-lite`** (`FinalSynthesis` pin chuẩn, 0x `3.6-flash`) | **`gemini-3.5-flash-lite`** (0x `3.6-flash`) |
| Latency tổng | `115.000ms` (115s) | **`43.700ms`** (43.7s) | **`70.368ms`** (70.4s) |
| `promptTokens` | cao + 3.6-flash | **`38.071`** (`4` LLM calls) | **`118.971`** (`8` LLM calls do 503 + 2x `RUN_CMD` fail rồi tự phục hồi bằng `RUN_CODE` + `READ_FILE`) |
| `qualityScore` | `94` | **`94`** | **`90`** |
| `verificationStatus` | `UNKNOWN` (`0.7654`) | **`VERIFIED`** (`0.9106`, `evidenceVerified: true`) | **`VERIFIED`** (`0.9612`, `evidenceVerified: true`) |
| Chạy file trên đĩa độc lập | pass | pass | `node output/sandbox_workspace/temp_v6_lru_cache.js` → **`All tests passed successfully! (EXIT=0)`** |

---

## 3. Chưa sửa được / Giới hạn còn tồn tại (Trung thực)

1. **Chưa chạy lại trực tiếp Suite 51 trên máy Linux thật tại phiên này:** Máy phát triển hiện tại chạy Windows (`win32`, không có Docker/WSL Linux daemon khả dụng). Nguyên nhân gốc trên Linux (`python` → `python3`, `ffprobe` fallback, Pillow ASCII, FFmpeg `mpeg4` fallback, `OUTPUT_DIR`) đã được sửa trong mã nguồn và kiểm chứng bằng test giả lập Linux (`cmds.python=false, cmds.python3=true, cmds.ffprobe=false`) ở Suite 52 Test 1 + chạy thật Suite 51 (`5/5`) trên Windows; vẫn cần chạy 1 lần `node tests/test_phase14_autonomous_capability_acquisition.js` trên container Linux đích để xác nhận 100% ở tầng hệ điều hành.
2. **Độ trễ mạng ở tầng API Gemini cho câu đơn giản (~6.4s–8.2s):** Dù đã cắt từ `9.756` xuống `15` prompt tokens và còn đúng `1` LLM call, thời gian phản hồi thực tế vẫn phụ thuộc RTT/TTFT của API Gemini từ máy local (`~6.4s`).
3. **Phương sai khi chạy task code khó trên model yếu (`gemini-3.5-flash-lite`):** Model yếu vẫn có thể gặp HTTP 503 hoặc tự chọn sai công cụ ở bước đầu (`RUN_CMD` fail 2 lần ở Run 2 trước khi tự phục hồi bằng `RUN_CODE` và `READ_FILE`), đẩy tổng `promptTokens` từ `38k` lên `119k`.
4. **Gmail & Google Calendar chưa có OAuth2 interactive flow:** Bản v6 chỉ hỗ trợ kiểm tra OAuth token thật từ biến môi trường và từ chối trung thực khi chưa kết nối (không bịa email/lịch); chưa xây UI/callback OAuth2 hoàn chỉnh cho người dùng tự đăng nhập Google.
5. **Chưa có module quản lý chi tiêu và danh bạ:** Trợ lý cá nhân cục bộ hiện bao phủ Task, Note, Reminder, Morning Briefing + REST API `/api/assistant/*`; chưa thêm sổ chi tiêu (expenses) hay danh bạ (contacts).
6. **Sandbox chưa cô lập bằng Docker thật khi host không có Docker:** Khi không có Docker daemon, `CapabilitySandbox` chạy process-isolation + path confinement + env scrubbing + static security audit (đã pass 6 kịch bản tấn công ở Suite 51 Test E), không phải kernel container isolation.
