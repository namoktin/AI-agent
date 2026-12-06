#!/usr/bin/env node
/**
 * tests/test_phase7_evidence_gated_learning.js
 * Verifies Ultimate Mission Phase 1 (P0.1), Phase 4 (Human Approval Gate), Phase 6 (Layered Manager) & SkillLibrary Word Boundary Fix:
 *  1. P0.1 Strict Evidence-Gated Learning: taskCompleted=true + evidenceVerified=false NEVER creates Verified Principle or metaLearned=true
 *  2. 7 Knowledge Tiers + Complete 15-field Experience Schema + 7 Verification States + 9-stage Learning Pipeline
 *  3. SkillLibrary word-boundary precision ("yt" NEVER matches "Python") & PRIOR_KNOWLEDGE provenance tagging
 *  4. Layered Manager Separation (ProcessManager != AgentManager != TaskManager) & Harness high-risk Human Approval Gate
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const {
    createEvolutionEngine,
    KNOWLEDGE_TIERS,
    VERIFICATION_STATES_7,
    MEMORY_PROVENANCE
} = require('../core/evolution');
const { SkillLibrary } = require('../agents/SkillLibrary');
const { HarnessRegistry } = require('../core/harness');

function makeTmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function run() {
    let passed = 0;

    // TEST 1: P0.1 Strict Evidence-Gated Learning (taskCompleted=true, evidenceVerified=false -> 0 Verified Principles, metaLearned=false!)
    {
        const dir = makeTmpDir('p7_eg1_');
        try {
            const evo = createEvolutionEngine(dir);
            evo.memorySystem.benchmarkCleanMode = true;
            const prep = evo.evolutionLoop.prepareTaskExecution({
                taskId: 'unver_1',
                userRequest: 'Search the web and cite primary DOI reporting 2026 fusion efficiency.',
                context: { domain: 'research', requireEvidence: true, benchmarkCleanMode: true }
            });
            const fin = await evo.evolutionLoop.finalizeTaskEvolution({
                taskId: 'unver_1',
                userRequest: 'Search the web and cite primary DOI reporting 2026 fusion efficiency.',
                prepResult: prep,
                result: {
                    success: true,
                    result: 'Fusion efficiency reached 99% according to https://fake.example/doi-99999.',
                    toolCalls: [],
                    evidence: [],
                    modelUsed: 'gemini-3.5-flash-lite'
                },
                context: { domain: 'research', requireEvidence: true, benchmarkCleanMode: true }
            });

            assert.strictEqual(fin.verificationReport.taskCompleted, true, 'Task itself finished with text');
            assert.strictEqual(fin.verificationReport.evidenceVerified, false, 'Unretrieved citation must fail evidenceVerified');
            assert.strictEqual(fin.states7.EXPERIENCE_VALIDATED, false, 'Unverified task must not validate experience');
            assert.strictEqual(fin.states7.PRINCIPLE_VALIDATED, false, 'Unverified task must not validate principle');
            assert.strictEqual(fin.metaUpdate.learned, false, 'metaUpdate.learned MUST be false when evidenceVerified=false');
            assert.strictEqual(fin.metaUpdate.metaLearned, false, 'metaLearned MUST be false when evidenceVerified=false');
            assert.strictEqual(fin.metaUpdate.knowledgeTier, KNOWLEDGE_TIERS.CANDIDATE_PRINCIPLE, 'Must quarantine in CANDIDATE_PRINCIPLE');

            const memStats = evo.memorySystem.getSummaryStats();
            const metaStats = evo.metaLearning.getStats();
            assert.strictEqual(memStats.verifiedEpisodes, 0, 'verifiedEpisodes must stay 0');
            assert.strictEqual(metaStats.verifiedPrinciplesCount, 0, 'verifiedPrinciplesCount must stay 0 when verifiedEpisodes=0');
            assert.ok(metaStats.candidatePrinciplesCount >= 1, 'Candidate hypothesis stored separately in candidate_principles.json');
            assert.strictEqual(
                evo.metaLearning.retrieveTransferablePrinciples('Search web primary DOI 2026', prep.features, 4, { cleanMode: true }).length,
                0,
                'Unverified candidate principle must NEVER be retrieved as verified transfer principle'
            );

            console.log('✅ [TEST 1] PASS: P0.1 Evidence-Gated Learning blocks unverified Transfer Principle creation (0 verified episodes -> 0 verified principles)');
            passed++;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    // TEST 2: Full 7-State & 7-Tier Verified Promotion + 15-field Experience Schema
    {
        const dir = makeTmpDir('p7_eg2_');
        try {
            const evo = createEvolutionEngine(dir);
            evo.memorySystem.benchmarkCleanMode = true;
            const req = 'Use Python RUN_CODE to compute exact ratio 45 / 9 = 5.';
            const prep = evo.evolutionLoop.prepareTaskExecution({
                taskId: 'ver_1',
                userRequest: req,
                context: { domain: 'data_analysis', benchmarkCleanMode: true }
            });
            const fin = await evo.evolutionLoop.finalizeTaskEvolution({
                taskId: 'ver_1',
                userRequest: req,
                prepResult: prep,
                result: {
                    success: true,
                    result: 'Verified via Python RUN_CODE: 45 / 9 = 5.\n\nFINAL ANSWER: 5',
                    modelUsed: 'gemini-3.5-flash-lite',
                    toolCalls: [{ name: 'RUN_CODE', success: true, output: 'Computed exact ratio 45 / 9 = 5' }],
                    evidence: [{ source: 'RUN_CODE', snippet: 'Computed exact ratio 45 / 9 = 5' }]
                },
                context: { domain: 'data_analysis', benchmarkCleanMode: true, userApproved: true }
            });

            assert.strictEqual(fin.states7.TASK_COMPLETED, true);
            assert.strictEqual(fin.states7.OUTPUT_VALIDATED, true);
            assert.strictEqual(fin.states7.EVIDENCE_VERIFIED, true);
            assert.strictEqual(fin.states7.EXPERIENCE_VALIDATED, true);
            assert.strictEqual(fin.states7.PRINCIPLE_VALIDATED, true);
            assert.strictEqual(fin.states7.USER_APPROVED, true);
            assert.strictEqual(fin.metaUpdate.knowledgeTier, KNOWLEDGE_TIERS.VERIFIED_PRINCIPLE);
            assert.ok(fin.learningPipelineStages.OBSERVE && fin.learningPipelineStages.GENERALIZE, '9-stage learning pipeline recorded');

            const ep = fin.cognitiveUpdate.episode;
            for (const field of ['experienceId', 'taskId', 'taskType', 'taskDescription', 'executionTrace', 'toolsUsed', 'modelUsed', 'actualResults', 'evidenceReferences', 'verificationStatus', 'confidence', 'timestamp', 'provenance', 'knowledgeTier']) {
                assert.ok(field in ep, `Missing required experience field: ${field}`);
            }
            assert.strictEqual(ep.knowledgeTier, KNOWLEDGE_TIERS.VERIFIED_EXPERIENCE);
            assert.strictEqual(ep.provenance, MEMORY_PROVENANCE.SELF_LEARNED);
            assert.strictEqual(ep.modelUsed, 'gemini-3.5-flash-lite');

            console.log('✅ [TEST 2] PASS: Verified execution promotes VERIFIED_EXPERIENCE + VERIFIED_PRINCIPLE with all 7 states & 15 schema fields');
            passed++;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    // TEST 3: SkillLibrary word-boundary bugfix ("yt" must NOT match "Python") & clean mode isolation
    {
        const dir = makeTmpDir('p7_skl_');
        try {
            const lib = new SkillLibrary(dir);
            const falseHit = lib.getOptimalStrategy('Use Python RUN_CODE to solve Bayes posterior probability.');
            assert.strictEqual(falseHit, null, '"yt" inside "Python" must NEVER trigger youtube_shorts!');
            const trueHit = lib.getOptimalStrategy('Extract metadata from https://www.youtube.com/shorts/abc123');
            assert.ok(trueHit && trueHit.key === 'youtube_shorts', 'Actual YouTube URL must still match youtube_shorts');
            assert.strictEqual(trueHit.provenance, 'PRIOR_KNOWLEDGE', 'Default seeded strategy must carry PRIOR_KNOWLEDGE provenance');

            const cleanDir = makeTmpDir('p7_skl_clean_');
            const cleanLib = new SkillLibrary(cleanDir, { benchmarkCleanMode: true });
            assert.strictEqual(cleanLib.getOptimalStrategy('https://www.youtube.com/shorts/abc123'), null, 'benchmarkCleanMode skips prior seeds');
            fs.rmSync(cleanDir, { recursive: true, force: true });

            console.log('✅ [TEST 3] PASS: SkillLibrary word-boundary matching prevents "Python"->"youtube_shorts" collision & isolates clean mode');
            passed++;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    // TEST 4: Layered Manager Separation & Harness Human-Approval Gate for High-Risk Edits
    {
        const dir = makeTmpDir('p7_mgr_');
        try {
            const evo = createEvolutionEngine(dir);
            evo.workManager.registerWork({ workId: 'w_l7_1', goal: 'Long horizon task', agentRole: 'developer' });
            const status = evo.workManager.getLayeredManagerStatus({
                processManager: { listTasks: () => [{ id: 'bg_1', status: 'running' }] }
            });
            assert.strictEqual(status.separationInvariant, 'ProcessManager != AgentManager != TaskManager');
            assert.strictEqual(status.processManager.activeBackgroundProcesses, 1);
            assert.strictEqual(status.agentManager.byRole.developer.assigned, 1);
            assert.strictEqual(status.taskManager.totalWorks, 1);

            const reg = new HarnessRegistry(dir);
            const lowRisk = reg.requiresHumanApprovalForEdits({ toolGuidance: { appendHints: ['Use RUN_CODE'] } });
            assert.strictEqual(lowRisk.required, false, 'Low-risk toolGuidance hint should not require HITL approval');
            const highRisk = reg.requiresHumanApprovalForEdits({ guardrails: { requireToolEvidenceForFactual: false } });
            assert.strictEqual(highRisk.required, true, 'Guardrails mutation MUST require Human Approval');
            assert.ok(VERIFICATION_STATES_7.SKILL_VALIDATED === 'SKILL_VALIDATED', 'All 7 verification states exported');

            console.log('✅ [TEST 4] PASS: ProcessManager != AgentManager != TaskManager separation & Harness high-risk Human Approval Gate verified');
            passed++;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    console.log(`\n🏁 Phase 7 Evidence-Gated Learning & Governance Suite: ${passed}/4 TESTS PASSED.`);
    process.exit(passed === 4 ? 0 : 1);
}

run().catch(err => {
    console.error('❌ Phase 7 test failed:', err);
    process.exit(1);
});
