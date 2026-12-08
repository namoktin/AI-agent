/**
 * Suite 52: Phase 15 — Cyber Agent Pro v6 Upgrades & Live-Defect Fixes
 * Verifies all 7 v6 requirements without weakening any existing tests:
 *  1. Linux python3/ffprobe resolution & Suite 51 non-blocking gap detection
 *  2. Simple Knowledge Fast-Path (<100 prompt tokens, 1 LLM call, NOT_REQUIRED, evidenceVerified=true)
 *  3. Verifier fixes (coding task with passing tests -> VERIFIED without citations; knowledge -> NOT_REQUIRED)
 *  4. FinalSynthesis weak-model lock (no gemini-3.6-flash), 30s timeout cap, client-abort raw output & READ_FILE anti-fabrication
 *  5. Self-Debug Loop failure detection + exact "Reached maximum steps without final answer."
 *  6. Local Personal Assistant (zero API keys: task/note/reminder/morning briefing) + honest Gmail/Calendar OAuth refusal
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const AgentOrchestrator = require('../agents/AgentOrchestrator');
const { isSimpleKnowledgeQuestion } = AgentOrchestrator;
const { DependencyManager, resolvePythonBinary } = require('../core/capability/CapabilitySandbox');
const { CapabilityGapDetector } = require('../core/capability/CapabilityGapDetector');
const { EvidenceQualityAssessor } = require('../core/harness/EvidenceQualityAssessor');
const { createEvolutionEngine } = require('../core/evolution');
const { runFinalSynthesis, collectVerifiedDiskFilesForSynthesis } = require('../core/orchestrator/FinalSynthesis');
const { detectLatestCodeTestFailure } = require('../core/orchestrator/AdaptiveLoop');

async function runTests() {
    console.log('🧪 [Suite 52] Starting Phase 15 Cyber Agent Pro v6 Fixes & Personal Assistant Tests...\n');
    let passed = 0;
    const total = 6;
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-v6-suite52-'));

    try {
        // =====================================================================
        // TEST 1: Linux python3 & ffprobe fallback resolution (Suite 51 fix)
        // =====================================================================
        {
            const pyBin = resolvePythonBinary();
            assert.ok(pyBin === 'python' || pyBin === 'python3', `Unexpected python binary: ${pyBin}`);

            const dm = new DependencyManager();
            // Simulate Linux where python3 + ffmpeg exist, but bare `python` & `ffprobe` do NOT
            dm.inspectEnvironment = () => ({
                platform: 'linux',
                cmds: { python: false, python3: true, node: true, ffmpeg: true, ffprobe: false, git: true },
                pythonBinary: 'python3',
                pyLibs: { PIL: true, matplotlib: true, reportlab: true },
                inspectedAt: new Date().toISOString()
            });

            const valRes = dm.validateDependencies({
                binaries: ['python', 'ffmpeg', 'ffprobe'],
                pythonPackages: ['PIL']
            });
            assert.strictEqual(valRes.valid, true, `Linux python3+ffmpeg should satisfy deps: ${JSON.stringify(valRes)}`);
            assert.strictEqual(valRes.missingBins.length, 0, 'No missing binaries expected when python3 & ffmpeg exist');

            const detector = new CapabilityGapDetector();
            const gap = detector.detectGap({
                userRequest: 'Generate an MP4 video slideshow with ffmpeg and verify it',
                skillPlan: { skills: [] },
                envInventory: dm.inspectEnvironment()
            });
            assert.strictEqual(gap.hasGap, true, 'Should detect VideoCreation capability gap');
            assert.notStrictEqual(gap.gapType, 'DEPENDENCY_GAP', `Must NOT block as DEPENDENCY_GAP when python3 exists (got ${gap.gapType})`);
            assert.notStrictEqual(gap.recommendedAction, 'REQUEST_USER_APPROVAL', 'Must NOT block for user approval when python3+ffmpeg exist');

            console.log('✅ [TEST 1] Linux python3 & ffprobe resolution prevents false DEPENDENCY_GAP / BLOCKED');
            passed++;
        }

        // =====================================================================
        // TEST 2: Simple Knowledge Fast-Path (< 100 prompt tokens, 1 LLM call)
        // =====================================================================
        {
            assert.strictEqual(isSimpleKnowledgeQuestion('What is the capital of France?'), true);
            assert.strictEqual(isSimpleKnowledgeQuestion('Thủ đô của Việt Nam là gì?'), true);
            assert.strictEqual(isSimpleKnowledgeQuestion('Implement an O(1) LRU cache in Python and run unit tests'), false);
            assert.strictEqual(isSimpleKnowledgeQuestion('Add task: Review PR #42'), false);
            assert.strictEqual(isSimpleKnowledgeQuestion('What is the latest Bitcoin price today?'), false);

            const apiCalls = [];
            const mockFetch = async (url, opts) => {
                const body = JSON.parse(opts.body);
                apiCalls.push({ url, body });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{
                            content: { parts: [{ text: 'The capital of France is Paris.' }] },
                            finishReason: 'STOP'
                        }],
                        usageMetadata: {
                            promptTokenCount: 16,
                            candidatesTokenCount: 8,
                            totalTokenCount: 24
                        }
                    }),
                    text: async () => '{}'
                };
            };

            const orch = new AgentOrchestrator({
                apiKey: 'test-key-v6',
                defaultModel: 'gemini-3.5-flash-lite',
                baseDir: tmpBase,
                fetch: mockFetch,
                disableEvolution: true
            });

            const res = await orch.execute('What is the capital of France?', {
                enableSimpleFastPath: true,
                model: 'gemini-3.5-flash-lite'
            });

            assert.strictEqual(apiCalls.length, 1, `Expected exactly 1 LLM call, got ${apiCalls.length}`);
            assert.strictEqual(apiCalls[0].body.tools, undefined, 'Simple fast-path must NOT send heavy tool schemas');
            assert.strictEqual(res.success, true);
            assert.strictEqual(res.mode, 'simple_fast_path');
            assert.strictEqual(res.llmCalls, 1);
            assert.ok(/Paris/i.test(res.result), `Expected Paris in result, got: ${res.result}`);
            assert.ok(res.stats.taskUsage.promptTokens < 100, `Expected <100 prompt tokens, got ${res.stats.taskUsage.promptTokens}`);
            assert.strictEqual(res.verificationReport.verificationStatus, 'NOT_REQUIRED');
            assert.strictEqual(res.verificationReport.evidenceVerified, true);

            console.log(`✅ [TEST 2] Simple Knowledge Fast-Path: 1 LLM call, ${res.stats.taskUsage.promptTokens} prompt tokens, verification=NOT_REQUIRED`);
            passed++;
        }

        // =====================================================================
        // TEST 3: Verifier Fixes (Passing Coding Tests & Simple Knowledge)
        // =====================================================================
        {
            const codeAssess = await EvidenceQualityAssessor.assess({
                task: {
                    prompt: 'Implement an O(1) LRU Cache in JavaScript and verify with unit tests',
                    domain: 'coding'
                },
                executionResult: {
                    success: true,
                    output: 'Implemented LRUCache with Map + doubly-linked semantics in lru_cache.js. All 12 unit tests passed.',
                    toolCalls: [
                        { name: 'WRITE_FILE', success: true, args: { filePath: 'lru_cache.js' }, output: 'Written 1420 bytes' },
                        { name: 'RUN_CODE', success: true, output: 'Running 12 LRU O(1) tests...\nALL 12 TESTS PASSED (exitCode=0)' }
                    ],
                    evidence: [
                        { source: 'RUN_CODE', snippet: 'Running 12 LRU O(1) tests...\nALL 12 TESTS PASSED (exitCode=0)' }
                    ]
                }
            });

            assert.strictEqual(codeAssess.verified, true, `Passing code test MUST be verified=true (got ${JSON.stringify(codeAssess)})`);
            assert.ok(codeAssess.score >= 0.85, `Expected high evidence score >= 0.85, got ${codeAssess.score}`);

            const evoLoop = createEvolutionEngine(tmpBase).evolutionLoop;
            const codeVer = await evoLoop.verifyExecutionOutcome({
                userRequest: 'Implement an O(1) LRU Cache in JavaScript and verify with unit tests',
                result: {
                    success: true,
                    mode: 'adaptive_standard',
                    result: 'Implemented LRUCache in lru_cache.js. All 12 unit tests passed.',
                    toolCalls: [
                        { name: 'WRITE_FILE', success: true, args: { filePath: 'lru_cache.js' }, output: 'Written 1420 bytes' },
                        { name: 'RUN_CODE', success: true, output: 'ALL 12 TESTS PASSED' }
                    ],
                    evidence: [{ source: 'RUN_CODE', snippet: 'ALL 12 TESTS PASSED' }]
                }
            });
            assert.strictEqual(codeVer.verificationStatus, 'VERIFIED', `Expected coding test VERIFIED, got ${codeVer.verificationStatus}`);
            assert.strictEqual(codeVer.evidenceVerified, true, 'Passing code test MUST have evidenceVerified=true');

            const simpleVer = await evoLoop.verifyExecutionOutcome({
                userRequest: 'What is the capital of France?',
                result: {
                    success: true,
                    mode: 'simple_fast_path',
                    result: 'Paris is the capital of France.',
                    toolCalls: [],
                    evidence: []
                }
            });
            assert.strictEqual(simpleVer.verificationStatus, 'NOT_REQUIRED', `Expected NOT_REQUIRED, got ${simpleVer.verificationStatus}`);
            assert.strictEqual(simpleVer.evidenceVerified, true, 'Knowledge question must not fail evidenceVerified');

            console.log(`✅ [TEST 3] Verifier Fixes: coding passing test -> VERIFIED (${codeAssess.score}), knowledge -> NOT_REQUIRED`);
            passed++;
        }

        // =====================================================================
        // TEST 4: FinalSynthesis Weak-Model Lock, 30s Cap, Abort Guard & READ_FILE Ground Truth
        // =====================================================================
        {
            const diskFile = path.join(tmpBase, 'lru_disk_truth.js');
            const diskCode = 'class LRUCache {\n  constructor(cap) { this.SENTINEL_DISK_PROOF = 9001; this.cap = cap; }\n}\nmodule.exports = { LRUCache };\n';
            fs.writeFileSync(diskFile, diskCode, 'utf8');

            const sampleConv = [
                { role: 'user', parts: [{ text: 'Write LRU cache to lru_disk_truth.js and test it' }] },
                {
                    role: 'model',
                    parts: [{ functionCall: { name: 'WRITE_FILE', args: { filePath: diskFile } } }]
                },
                {
                    role: 'user',
                    parts: [{ functionResponse: { name: 'WRITE_FILE', response: { success: true, data: { filePath: diskFile } } } }]
                },
                {
                    role: 'user',
                    parts: [{ functionResponse: { name: 'RUN_CODE', response: { success: true, data: { stdout: 'ALL LRU TESTS PASSED' } } } }]
                }
            ];

            const collected = collectVerifiedDiskFilesForSynthesis(sampleConv, tmpBase);
            assert.strictEqual(collected.files.length, 1, 'Should read 1 real file from disk');
            assert.ok(collected.block.includes('SENTINEL_DISK_PROOF = 9001'), 'Must contain verbatim disk code');

            // 4a. Weak-model lock: even WITHOUT strictPinnedModel, gemini-3.5-flash-lite must NEVER call gemini-3.6-flash
            const seenCalls = [];
            const fakeOrch = {
                baseDir: tmpBase,
                defaultModel: 'gemini-3.5-flash-lite',
                apiKeys: ['k1'],
                currentKeyIndex: 0,
                config: { timeout: 600000 },
                asyncLocalStorage: { getStore: () => null },
                modelRouter: {
                    isModelAvailable: () => true,
                    resolveModel: () => 'gemini-3.5-flash-lite',
                    acquireDispatchSlot: async () => ({ granted: true, slotId: 's1' }),
                    releaseDispatchSlot: () => {}
                },
                log: () => {},
                _extractAllToolEvidence: () => 'TOOL OUTPUT: ALL LRU TESTS PASSED',
                _extractTokensFromResponseData: () => ({ promptTokens: 50, completionTokens: 20, totalTokens: 70 }),
                _recordTokenUsage: () => {},
                _callModelApi: async (opts) => {
                    seenCalls.push(opts);
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            candidates: [{
                                content: { parts: [{ text: 'Verified report matching disk file.' }] },
                                finishReason: 'STOP'
                            }]
                        })
                    };
                }
            };

            const synRes = await runFinalSynthesis(fakeOrch, {
                payload: { userRequest: 'Write LRU cache and report code', context: { model: 'gemini-3.5-flash-lite' } },
                requestBody: {},
                conversationContents: sampleConv,
                currentText: '',
                modelName: 'gemini-3.5-flash-lite',
                externalSignal: null,
                isUsingCustomAi: false,
                isBenchmarkOrFactual: false,
                toolIterationCount: 2
            });

            assert.strictEqual(seenCalls.length, 1, 'Expected 1 synthesis call');
            assert.strictEqual(seenCalls[0].modelName, 'gemini-3.5-flash-lite', `FORBIDDEN model jump! Used ${seenCalls[0].modelName}`);
            assert.ok(seenCalls[0].timeoutMs <= 30000, `Timeout cap violated: ${seenCalls[0].timeoutMs}ms > 30000ms`);
            const sentPrompt = seenCalls[0].requestBody.contents[0].parts[0].text;
            assert.ok(sentPrompt.includes('VERIFIED DISK FILE (READ_FILE GROUND TRUTH)'), 'Must inject READ_FILE ground truth block');
            assert.ok(sentPrompt.includes('SENTINEL_DISK_PROOF = 9001'), 'Must inject real code from disk');
            assert.strictEqual(synRes.finModel, 'gemini-3.5-flash-lite');

            // 4b. Client disconnect guard: returns raw tool output immediately without calling LLM
            const abortCtrl = new AbortController();
            abortCtrl.abort(new Error('Client closed socket'));
            const beforeCalls = seenCalls.length;
            const abortedRes = await runFinalSynthesis(fakeOrch, {
                payload: { userRequest: 'Write LRU cache', context: { model: 'gemini-3.5-flash-lite' } },
                requestBody: {},
                conversationContents: sampleConv,
                currentText: '',
                modelName: 'gemini-3.5-flash-lite',
                externalSignal: abortCtrl.signal,
                isUsingCustomAi: false,
                isBenchmarkOrFactual: false,
                toolIterationCount: 2
            });
            assert.strictEqual(seenCalls.length, beforeCalls, 'Aborted client MUST NOT invoke synthesis LLM');
            assert.strictEqual(abortedRes.clientAborted, true);
            assert.ok(abortedRes.text.includes('ALL LRU TESTS PASSED'), 'Aborted synthesis must return raw tool output immediately');

            console.log('✅ [TEST 4] FinalSynthesis: weak-model pinned, 30s timeout cap, abort returns tool output, READ_FILE ground truth injected');
            passed++;
        }

        // =====================================================================
        // TEST 5: Self-Debug Failure Detector & Exact Max-Steps Message
        // =====================================================================
        {
            const failingConv = [
                {
                    role: 'user',
                    parts: [{
                        functionResponse: {
                            name: 'RUN_CODE',
                            response: { success: false, exitCode: 1, stdout: 'Traceback (most recent call last):\nAssertionError: expected 2 got 1' }
                        }
                    }]
                }
            ];
            const failDet = detectLatestCodeTestFailure(failingConv);
            assert.strictEqual(failDet.failed, true, 'Must detect failing test run');

            const repairedConv = [
                ...failingConv,
                {
                    role: 'user',
                    parts: [{
                        functionResponse: {
                            name: 'RUN_CODE',
                            response: { success: true, exitCode: 0, stdout: 'ALL 5 TESTS PASSED' }
                        }
                    }]
                }
            ];
            const passDet = detectLatestCodeTestFailure(repairedConv);
            assert.strictEqual(passDet.failed, false, 'Must detect repaired passing test run');

            // Max-steps exact message test
            const endlessToolFetch = async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [{
                        content: {
                            parts: [{ functionCall: { name: 'LIST_FILES', args: { dirPath: '.' } } }]
                        },
                        finishReason: 'STOP'
                    }],
                    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 }
                }),
                text: async () => '{}'
            });

            const maxStepOrch = new AgentOrchestrator({
                apiKey: 'test-key-v6',
                defaultModel: 'gemini-3.5-flash-lite',
                baseDir: tmpBase,
                fetch: endlessToolFetch,
                disableEvolution: true
            });
            maxStepOrch.toolExecutor.executeToolsParallel = async (calls) => calls.map(c => ({
                tool: c.name,
                status: 'success',
                success: true,
                data: { files: ['a.js'] }
            }));

            const maxStepRes = await maxStepOrch.callAgent('developer', {
                task: 'Inspect workspace endlessly',
                context: { maxToolIterations: 2, model: 'gemini-3.5-flash-lite', strictPinnedModel: true }
            }, 1, 0);

            assert.strictEqual(maxStepRes.status, 'MAX_STEPS_REACHED');
            assert.strictEqual(
                maxStepRes.response,
                'Reached maximum steps without final answer.',
                `Exact max-steps string mismatch: "${maxStepRes.response}"`
            );

            console.log('✅ [TEST 5] Self-Debug detector + Exact max-steps string verified');
            passed++;
        }

        // =====================================================================
        // TEST 6: Local Personal Assistant (Zero Keys) + Honest OAuth Refusal
        // =====================================================================
        {
            let unexpectedLlmCalls = 0;
            const paOrch = new AgentOrchestrator({
                apiKey: 'unused',
                defaultModel: 'gemini-3.5-flash-lite',
                baseDir: tmpBase,
                fetch: async () => { unexpectedLlmCalls++; throw new Error('Should not call LLM for local PA'); }
            });

            const r1 = await paOrch.execute('Add task: Ship Cyber Agent Pro v6 release');
            assert.strictEqual(r1.success, true);
            assert.strictEqual(r1.mode, 'personal_assistant_local');
            assert.ok(r1.result.includes('Ship Cyber Agent Pro v6 release'));

            const r2 = await paOrch.execute('Note: Always use python3 on Linux containers');
            assert.strictEqual(r2.success, true);
            assert.ok(r2.result.includes('python3'));

            const r3 = await paOrch.execute('Remind me to verify clean ZIP archive at 09:30');
            assert.strictEqual(r3.success, true);
            assert.ok(r3.result.includes('verify clean ZIP archive'));

            const r4 = await paOrch.execute('Morning briefing');
            assert.strictEqual(r4.success, true);
            assert.ok(r4.result.includes('Ship Cyber Agent Pro v6 release'));
            assert.ok(r4.result.includes('verify clean ZIP archive'));
            assert.ok(/not connected|OAuth/i.test(r4.result), 'Briefing must honestly report Gmail/Calendar OAuth not connected');

            const r5 = await paOrch.execute('Check my Gmail inbox');
            assert.strictEqual(r5.success, true);
            assert.strictEqual(r5.mode, 'personal_assistant_local');
            assert.ok(/OAuth|not connected/i.test(r5.result), 'Must honestly refuse Gmail without OAuth');
            assert.strictEqual(unexpectedLlmCalls, 0, 'Local Personal Assistant must use 0 LLM calls');

            console.log('✅ [TEST 6] Local Personal Assistant (task/note/reminder/briefing + honest OAuth refusal, 0 LLM calls)');
            passed++;
        }
    } finally {
        try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (_) {}
    }

    console.log(`\n🏁 [Suite 52] KẾT QUẢ: ${passed}/${total} TESTS PASSED`);
    if (passed !== total) process.exit(1);
}

runTests().catch(err => {
    console.error('❌ [Suite 52] FATAL:', err);
    process.exit(1);
});
