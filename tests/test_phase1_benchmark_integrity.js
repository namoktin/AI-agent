#!/usr/bin/env node
/**
 * tests/test_phase1_benchmark_integrity.js
 * Phase 1 Empirical Tests:
 *  1. REAL_LLM vs MOCK_MODE adapter separation + zero mock contamination + secret scrubbing
 *  2. No silent fallback to mock on API/quota failure + INFRA_FAILURE vs CAPABILITY_FAILURE accounting
 *  3. Memory Provenance (SELF_LEARNED, DEV_PROVIDED, SEEDED, EXTERNAL_RETRIEVED, UNVERIFIED_INFERENCE)
 *  4. Clean-Memory mode (zero legacy experiences.json seed leakage) + anti-bypass pipeline guard
 *  5. Retrieval count decoupled from confidence/trust score
 *  6. Disjoint 14-Category x (14 Train + 14 Val + 56 Holdout = 84) Dataset Split Integrity
 */

'use strict';

process.env.TTS_PROVIDER = 'google';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const {
    UnifiedMemorySystem,
    EPISTEMIC_STATES,
    MEMORY_PROVENANCE
} = require('../core/evolution');
const {
    BENCHMARK_MODES,
    OUTCOME_CLASS,
    BenchmarkIntegrityError,
    RealLlmBenchmarkAdapter,
    MockBenchmarkAdapter,
    createBenchmarkAdapter,
    assertRealBenchmarkReport,
    verifyDisjointTaskSplits
} = require('../core/harness');
const {
    SKILL_CATEGORIES_14,
    loadClean14GroupDataset
} = require('../benchmarks/level7/holdout_14groups_dataset');

async function runTests() {
    let passed = 0;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber_p1_integrity_'));

    try {
        // TEST 1: Adapter separation rejects mock fetch in REAL_LLM mode and blocks silent fallback
        {
            const mockFetch = async () => ({
                ok: true,
                status: 200,
                json: async () => ({ candidates: [{ content: { parts: [{ text: 'mocked' }] } }] })
            });
            const mockOrch = new AgentOrchestrator('fake_test_key', {
                baseDir: tmpRoot,
                fetch: mockFetch,
                disableEvolution: true
            });
            assert.throws(
                () => new RealLlmBenchmarkAdapter({ orchestrator: mockOrch, pinnedModel: 'gemini-3.5-flash-lite' }),
                (err) => err instanceof BenchmarkIntegrityError && err.code === 'MOCK_FETCH_FORBIDDEN'
            );

            // Runtime guard inside AgentOrchestrator.execute when allowMockFallback=false
            await assert.rejects(
                () => mockOrch.execute('Say hello', {
                    taskId: 'p1_forbid_fallback',
                    allowMockFallback: false,
                    executionMode: 'adaptive'
                }),
                /BENCHMARK_INTEGRITY_VIOLATION/
            );

            // MockBenchmarkAdapter cleanly marks MOCK_MODE & ineligible for real eval
            const mockAdapter = createBenchmarkAdapter({
                mode: BENCHMARK_MODES.MOCK_MODE,
                orchestrator: mockOrch,
                pinnedModel: 'mock-model'
            });
            const mockTrial = await mockAdapter.runTask({
                id: 't_mock_1',
                category: 'general_reasoning',
                prompt: 'Test mock separation',
                checkFn: (out) => /mocked/i.test(out)
            }, { disableEvolution: true });
            assert.strictEqual(mockTrial.benchmarkMode, BENCHMARK_MODES.MOCK_MODE);
            assert.strictEqual(mockTrial.eligibleForRealEvaluation, false);
            const mockSummary = mockAdapter.computeSummary();
            assert.throws(
                () => assertRealBenchmarkReport(mockSummary),
                (err) => err instanceof BenchmarkIntegrityError && err.code === 'NON_REAL_REPORT'
            );
            passed++;
            console.log('✅ [TEST 1] PASS: Strict REAL_LLM vs MOCK_MODE separation & anti-mock contamination');
        }

        // TEST 2: Real API error -> INFRA_FAILURE classification (never fake success, never fall back) & secret scrubbing
        {
            const errReport = {
                benchmarkMode: BENCHMARK_MODES.REAL_LLM,
                eligibleForRealEvaluation: true,
                trials: [
                    {
                        taskId: 'r_ok',
                        outcomeClass: OUTCOME_CLASS.PASS,
                        benchmarkMode: BENCHMARK_MODES.REAL_LLM,
                        llmCallEvidence: [{
                            provider: 'google_gemini',
                            endpointHost: 'generativelanguage.googleapis.com',
                            endpointPath: '/v1beta/models/gemini-3.5-flash-lite:generateContent',
                            httpStatus: 200,
                            ok: true,
                            isMock: false
                        }],
                        legacyExperiencesLoaded: 0
                    },
                    {
                        taskId: 'r_429',
                        outcomeClass: OUTCOME_CLASS.INFRA_FAILURE,
                        benchmarkMode: BENCHMARK_MODES.REAL_LLM,
                        llmCallEvidence: [{
                            provider: 'google_gemini',
                            endpointHost: 'generativelanguage.googleapis.com',
                            httpStatus: 429,
                            ok: false,
                            isMock: false
                        }],
                        legacyExperiencesLoaded: 0
                    }
                ]
            };
            assert.strictEqual(assertRealBenchmarkReport(errReport, { requireZeroSeedLeakage: true }), true);

            // Detect secret leak inside telemetry
            const leakyReport = JSON.parse(JSON.stringify(errReport));
            leakyReport.trials[0].outputExcerpt = 'AIzaSyFakeSecretToken1234567890ABCDEFGHIJ';
            assert.throws(
                () => assertRealBenchmarkReport(leakyReport),
                (err) => err instanceof BenchmarkIntegrityError && err.code === 'SECRET_LEAK_DETECTED'
            );

            // Detect mock contamination inside REAL_LLM report
            const mixedReport = JSON.parse(JSON.stringify(errReport));
            mixedReport.trials[1].llmCallEvidence[0].isMock = true;
            assert.throws(
                () => assertRealBenchmarkReport(mixedReport),
                (err) => err instanceof BenchmarkIntegrityError && err.code === 'MOCK_HTTP_EVIDENCE'
            );
            passed++;
            console.log('✅ [TEST 2] PASS: INFRA_FAILURE honesty, secret-leak guard & mock-in-real detector');
        }

        // TEST 3: Memory Provenance & Zero Seed Leakage + Anti-Bypass Pipeline Proof
        {
            const cleanDir = path.join(tmpRoot, 'clean_mem');
            const mem = new UnifiedMemorySystem(cleanDir, {
                benchmarkCleanMode: true,
                requirePipelineProofForSelfLearned: true,
                experiencesPath: path.join(__dirname, '..', 'memory', 'experiences.json')
            });

            // 1) Pre-seeded / dev-provided / answer-key injections blocked or quarantined under benchmarkCleanMode
            assert.throws(
                () => mem.recordEpisode({ goal: 'Holdout question', lesson: 'expected_answer: 42', provenance: MEMORY_PROVENANCE.SEEDED }),
                /Anti-Seed-Leakage Guard/
            );
            assert.throws(
                () => mem.recordEpisode({ goal: 'Cheat direct write', lesson: 'Use shortcut X', provenance: MEMORY_PROVENANCE.SELF_LEARNED, verified: true }),
                /Anti-Bypass Guard/
            );

            // 2) Record legitimate SEEDED and DEV_PROVIDED and SELF_LEARNED (with valid pipeline proof)
            mem.recordEpisode({ goal: 'Seeded legacy pattern', lesson: 'Old hint', origin: 'seeded', verified: true });
            mem.recordEpisode({ goal: 'Dev provided hint', lesson: 'Developer rule', origin: 'dev_provided', verified: true });
            const proof = mem.issuePipelineProof('t_real_learn_1');
            const selfEp = mem.recordEpisode({
                taskId: 't_real_learn_1',
                goal: 'Filter OK rows in CSV before computing latency average',
                domain: 'tool_use',
                lesson: 'Always filter status==OK via RUN_CODE pandas before averaging latency',
                provenance: MEMORY_PROVENANCE.SELF_LEARNED,
                pipelineProof: proof,
                epistemicState: EPISTEMIC_STATES.VERIFIED,
                confidence: 0.82
            });
            assert.strictEqual(selfEp.provenance, MEMORY_PROVENANCE.SELF_LEARNED);
            assert.strictEqual(selfEp.pipelineVerified, true);

            // 3) Clean retrieval MUST return 0 legacy experiences, 0 SEEDED, 0 DEV_PROVIDED, and return ONLY SELF_LEARNED
            const retClean = mem.retrieveContextForTask('Filter OK rows in CSV latency average', {
                domain: 'tool_use',
                benchmarkCleanMode: true,
                trackRetrieval: true
            });
            assert.strictEqual(retClean.legacyExperiences.length, 0, 'legacy experiences.json must never leak in clean mode');
            assert.strictEqual(retClean.retrievalMeta.leakageFree, true);
            assert(retClean.episodes.length === 1 && retClean.episodes[0].provenance === MEMORY_PROVENANCE.SELF_LEARNED);

            // 4) Retrieval count MUST increment WITHOUT raising confidence!
            const afterRet = mem._readEpisodes().find(e => e.episodeId === selfEp.episodeId);
            assert.strictEqual(afterRet.retrievalCount, 1);
            assert.strictEqual(afterRet.confidence, 0.82, 'raw retrieval must NOT inflate epistemic confidence');

            // 5) Clean slate returns completely empty memory
            const slate = mem.retrieveContextForTask('Filter OK rows', { cleanSlate: true });
            assert.strictEqual(slate.episodes.length, 0);
            assert.strictEqual(slate.semanticKnowledge.length, 0);
            assert.strictEqual(slate.proceduralStrategies.length, 0);

            passed++;
            console.log('✅ [TEST 3] PASS: 5-tier Provenance, zero seed leakage, anti-bypass & decoupled retrievalCount');
        }

        // TEST 4: 14-Category Disjoint Train(14) + Validation(14) + Holdout(56) = 84 Tasks Integrity
        {
            const dataDir = path.join(tmpRoot, 'dataset_work');
            const ds = loadClean14GroupDataset(dataDir);
            assert.strictEqual(ds.categories.length, 14);
            assert.strictEqual(SKILL_CATEGORIES_14.length, 14);
            assert.strictEqual(ds.train.length, 14);
            assert.strictEqual(ds.validation.length, 14);
            assert.strictEqual(ds.holdout.length, 56);

            // Verify 4 holdout tasks per every single one of 14 categories
            for (const cat of SKILL_CATEGORIES_14) {
                const count = ds.holdout.filter(t => t.category === cat).length;
                assert.strictEqual(count, 4, `Expected 4 holdout tasks for ${cat}, got ${count}`);
            }

            const splitCheck = verifyDisjointTaskSplits(ds.train, ds.validation, ds.holdout);
            assert.strictEqual(splitCheck.disjoint, true, `Splits overlapped: ${JSON.stringify(splitCheck)}`);
            assert(fs.existsSync(path.join(dataDir, 'holdout_metrics.csv')));
            assert(fs.existsSync(path.join(dataDir, 'dag_pipeline.json')));
            assert(fs.existsSync(path.join(dataDir, 'hyperion_spec_v42.md')));

            passed++;
            console.log(`✅ [TEST 4] PASS: Disjoint 14-group splits (Train=${ds.train.length}, Val=${ds.validation.length}, Holdout=${ds.holdout.length}, Hash=${splitCheck.hashes.holdout})`);
        }

        console.log(`\n🏁 Phase 1 Benchmark Integrity & Provenance Suite: ${passed}/4 TESTS PASSED.`);
    } finally {
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    }
}

runTests().catch(err => {
    console.error('❌ Phase 1 test failed:', err);
    process.exit(1);
});
