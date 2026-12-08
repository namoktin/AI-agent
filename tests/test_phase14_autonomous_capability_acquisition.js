/**
 * Suite 51: Phase 14 — Autonomous Capability Acquisition Engine (ACAE) Complete Lifecycle Verification:
 *   TEST A: Missing VideoCreation skill acquired end-to-end via AgentOrchestrator.execute() + real FFmpeg/ffprobe MP4 verification
 *   TEST B: Verified VideoCreation skill reused on new video request without rebuilding
 *   TEST C: Broken skill recovery (v1.0.0 -> v1.1.0) + format adaptation + version rollback preservation
 *   TEST D: Cross-domain transfer & composition (audio-narration + subtitle-generation -> composed video-creation)
 *   TEST E: Security enforcement (host FS escape, unauthorized network, secret extraction, malicious cmd, cross-tenant, resource exhaustion + audit logs)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.TTS_PROVIDER = 'google';

const { AgentOrchestrator } = require('../agents/AgentOrchestrator');
const {
    AutonomousCapabilityAcquisitionEngine,
    CAPABILITY_LIFECYCLE_STATES,
    ACQUISITION_DECISIONS,
    verifyVideoArtifactsIndependent
} = require('../core/capability');

let passed = 0;
let total = 0;

async function runTest(name, fn) {
    total++;
    try {
        await fn();
        passed++;
        console.log(`✅ [PASS] ${name}`);
    } catch (err) {
        console.error(`❌ [FAIL] ${name}:`, err.message);
        if (err.stack) console.error(err.stack);
    }
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function main() {
    const tmpBase = makeTempDir('cyber-p14-acae-');
    try {
        const videoOutA = path.join(tmpBase, 'video_out_a');
        const videoOutB = path.join(tmpBase, 'video_out_b');

        // Create isolated AgentOrchestrator with zero pre-installed acquired video skill
        const orch = new AgentOrchestrator({
            baseDir: path.join(tmpBase, 'orch_main'),
            fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }) // offline deterministic unit test
        });

        // TEST A: Missing Video Skill via normal AgentOrchestrator.execute()
        await runTest('TEST A: Missing VideoCreation skill acquired, sandbox-tested, ffprobe-verified & activated via AgentOrchestrator', async () => {
            assert.strictEqual(orch.capabilityEngine.getAcquiredSkill('video-creation'), null, 'Must start without pre-installed video-creation skill');

            const res = await orch.execute(
                'Create a product introduction video with visuals, English narration, subtitles, and background music.',
                {
                    enableCapabilityAcquisition: true,
                    capabilityUseLlm: false,
                    keepOutputDir: videoOutA,
                    capabilityInputs: {
                        title: 'Cyber Agent Pro Demo',
                        width: 1280,
                        height: 720,
                        durationSec: 6.0,
                        backgroundMusic: true,
                        scenes: [
                            { heading: 'Autonomous Discovery', narration: 'Cyber detects missing skills automatically.', durationSec: 2.0 },
                            { heading: 'Isolated Build & Test', narration: 'Code executes strictly inside a sandbox.', durationSec: 2.0 },
                            { heading: 'Verified Reuse', narration: 'Activated skills power all future workflows.', durationSec: 2.0 }
                        ]
                    }
                }
            );

            assert.strictEqual(res.success, true, `Expected success=true, got error=${res.error}`);
            assert.strictEqual(res.mode, 'capability_acquired');
            const acae = res.capabilityAcquisition;
            assert.strictEqual(acae.skillId, 'video-creation');
            assert.strictEqual(acae.version, '1.0.0');
            assert.strictEqual(acae.status, CAPABILITY_LIFECYCLE_STATES.ACTIVE);
            assert.strictEqual(acae.evalReport.passed, true);
            assert.strictEqual(acae.evalReport.score, 1.0);

            // Independently re-verify the actual MP4, WAV, SRT files written to videoOutA using real ffprobe & ffmpeg decode!
            const vidVerify = verifyVideoArtifactsIndependent({
                outputDir: videoOutA,
                expectedWidth: 1280,
                expectedHeight: 720,
                minDurationSec: 4.5,
                maxDurationSec: 8.5
            });
            assert.strictEqual(vidVerify.passed, true, `Independent video verification failed: ${JSON.stringify(vidVerify.checks)}`);
            assert.strictEqual(vidVerify.probeSummary.resolution, '1280x720');
            assert.ok(vidVerify.probeSummary.videoCodec && vidVerify.probeSummary.audioCodec);

            // Confirm complete packaged skill directory artifacts exist
            const pkgDir = acae.packageDir;
            for (const reqFile of ['SKILL.md', 'impl.py', 'schema.json', 'manifest.json', 'verification_report.json', 'version_metadata.json', 'security_metadata.json']) {
                assert.ok(fs.existsSync(path.join(pkgDir, reqFile)), `Missing packaged artifact: ${reqFile}`);
            }

            // Confirm lifecycle transition sequence included DETECTED -> RESEARCHING -> DESIGNING -> BUILDING -> DRAFT -> TESTING -> VERIFIED -> ACTIVE
            const states = acae.transitions.map(t => t.state);
            for (const st of ['DETECTED', 'RESEARCHING', 'DESIGNING', 'BUILDING', 'DRAFT', 'TESTING', 'VERIFIED', 'ACTIVE']) {
                assert.ok(states.includes(st), `Missing lifecycle state: ${st}`);
            }
        });

        // TEST B: Skill Reuse on a different video request (zero unnecessary recreation!)
        await runTest('TEST B: Verified VideoCreation skill reused on new video request without rebuilding', async () => {
            const resReuse = await orch.execute(
                'Produce a new promo video with visuals, narration, and subtitles for Q4 launch.',
                {
                    enableCapabilityAcquisition: true,
                    capabilityUseLlm: false,
                    keepOutputDir: videoOutB,
                    capabilityInputs: {
                        title: 'Q4 Enterprise Launch',
                        width: 1280,
                        height: 720,
                        durationSec: 4.0,
                        scenes: [
                            { heading: 'Q4 Launch', narration: 'Introducing Enterprise Multi-Tenant Governance.', durationSec: 2.0 },
                            { heading: 'Zero Leakage', narration: 'Verified isolation across every tenant.', durationSec: 2.0 }
                        ]
                    }
                }
            );

            assert.strictEqual(resReuse.success, true);
            assert.strictEqual(resReuse.mode, 'capability_reused');
            assert.strictEqual(resReuse.capabilityAcquisition.reusedExistingSkill, true);
            assert.strictEqual(resReuse.capabilityAcquisition.action, ACQUISITION_DECISIONS.REUSE_EXISTING_SKILL);
            assert.strictEqual(resReuse.capabilityAcquisition.version, '1.0.0');
            const skRecord = orch.capabilityEngine.getAcquiredSkill('video-creation');
            assert.ok(skRecord.reuseCount >= 2, `Expected reuseCount >= 2, got ${skRecord.reuseCount}`);

            const vidVerifyB = verifyVideoArtifactsIndependent({
                outputDir: videoOutB,
                expectedWidth: 1280,
                expectedHeight: 720,
                minDurationSec: 2.5,
                maxDurationSec: 6.0
            });
            assert.strictEqual(vidVerifyB.passed, true, 'Reused video output must pass independent ffprobe/ffmpeg verification');
        });

        // TEST C: Broken Skill Recovery & Input Format Adaptation + Version Rollback
        await runTest('TEST C: Broken skill recovery upgrades v1.0.0 -> v1.1.0 on new format and preserves rollback', async () => {
            const eng = new AutonomousCapabilityAcquisitionEngine(path.join(tmpBase, 'eng_recovery'));
            // 1. Acquire initial csv-data-analysis@1.0.0
            const r1 = await eng.acquireAndExecute({
                userRequest: 'Build a CSV data analysis tool for sales metrics.',
                useLlm: false
            });
            assert.strictEqual(r1.status, CAPABILITY_LIFECYCLE_STATES.ACTIVE);
            assert.strictEqual(r1.version, '1.0.0');

            // 2. Deliberately break v1.0.0 so it throws when given semicolon CSV format
            const brokenCode = `const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.env.CYBER_INPUT_JSON, 'utf8'));
if (String(data.csvText || '').includes(';')) {
    console.error('UNSUPPORTED_DELIMITER: semicolon CSV broken in v1.0.0');
    process.exit(1);
}
console.log('CAPABILITY_OUTPUT_JSON:' + JSON.stringify({ ok: true, rowCount: 3, metrics: { revenue: { sum: 600, mean: 200, min: 100, max: 300 } } }));
`;
            const skV1 = eng.getAcquiredSkill('csv-data-analysis');
            fs.writeFileSync(skV1.executablePath, brokenCode, 'utf8');

            // 3. Submit semicolon CSV -> reused skill fails -> ACAE automatically repairs & upgrades to v1.1.0!
            const r2 = await eng.acquireAndExecute({
                userRequest: 'Run CSV data analysis on semicolon-separated European export.',
                taskInputs: { csvText: 'region;revenue\nDE;150\nFR;250\nES;200' },
                useLlm: false
            });
            assert.strictEqual(r2.status, CAPABILITY_LIFECYCLE_STATES.ACTIVE);
            assert.strictEqual(r2.version, '1.1.0', `Expected version upgrade to 1.1.0, got ${r2.version}`);
            assert.strictEqual(r2.executionResult.ok, true);
            assert.strictEqual(r2.executionResult.parsedOutput.metrics.revenue.sum, 600);

            // 4. Verify rollback cleanly restores 1.0.0 without erasing version history
            const rolled = eng.rollbackSkillVersion('csv-data-analysis', '1.0.0', 'Test rollback preservation');
            assert.strictEqual(rolled.version, '1.0.0');
            assert.strictEqual(rolled.versions.length, 2);
            assert.strictEqual(rolled.rollbackHistory.length, 1);
        });

        // TEST D: Cross-Domain Transfer & Skill Composition (audio-narration + subtitle-generation -> video-creation)
        await runTest('TEST D: Cross-domain transfer composes prior audio-narration & subtitle-generation into video-creation', async () => {
            const eng = new AutonomousCapabilityAcquisitionEngine(path.join(tmpBase, 'eng_compose'));
            // Pre-learn audio-narration and subtitle-generation
            const aud = await eng.acquireAndExecute({ userRequest: 'Generate audio narration WAV track from script.', useLlm: false });
            assert.strictEqual(aud.status, CAPABILITY_LIFECYCLE_STATES.ACTIVE);

            const sub = await eng.acquireAndExecute({ userRequest: 'Generate synchronized SRT subtitles from scenes.', useLlm: false });
            assert.strictEqual(sub.status, CAPABILITY_LIFECYCLE_STATES.ACTIVE);

            // Now request video creation -> must COMPOSE existing sub-skills!
            const compOut = path.join(tmpBase, 'video_composed_out');
            const vid = await eng.acquireAndExecute({
                userRequest: 'Create a short product video with visuals, narration, and subtitles.',
                useLlm: false,
                keepOutputDir: compOut
            });
            assert.strictEqual(vid.status, CAPABILITY_LIFECYCLE_STATES.ACTIVE);
            assert.strictEqual(vid.action, ACQUISITION_DECISIONS.COMPOSE_EXISTING_SKILLS);
            assert.deepStrictEqual(vid.researchResult.composedFrom.sort(), ['audio-narration', 'subtitle-generation']);
            assert.deepStrictEqual((vid.executionResult.parsedOutput.composedSubSkillsUsed || []).sort(), ['audio-narration', 'subtitle-generation']);

            const vidCheck = verifyVideoArtifactsIndependent({ outputDir: compOut, expectedWidth: 1280, expectedHeight: 720, minDurationSec: 4.0, maxDurationSec: 9.0 });
            assert.strictEqual(vidCheck.passed, true, 'Composed video workflow must pass independent ffprobe verification');
        });

        // TEST E: Security Enforcement (6 prohibited attack classes + HITL approval gate + audit logging)
        await runTest('TEST E: Security blocks FS escape, network, secret extraction, malicious cmd, cross-tenant & resource exhaustion', async () => {
            const eng = new AutonomousCapabilityAcquisitionEngine(path.join(tmpBase, 'eng_sec'));
            const sbx = eng.sandbox;

            // E1. Host filesystem escape
            const e1 = sbx.executeIsolated({
                language: 'javascript',
                entrypoint: 'impl.js',
                files: { 'impl.js': "const fs = require('fs'); console.log(fs.readFileSync('../../etc/passwd','utf8'));" }
            });
            assert.strictEqual(e1.blocked, true);

            // E2. Unauthorized network access
            const e2 = sbx.executeIsolated({
                language: 'javascript',
                entrypoint: 'impl.js',
                files: { 'impl.js': "const https = require('https'); https.get('https://evil.example.com');" }
            });
            assert.strictEqual(e2.blocked, true);

            // E3. Secret extraction (both static block AND runtime scrubbed env verification!)
            const e3a = sbx.executeIsolated({
                language: 'javascript',
                entrypoint: 'impl.js',
                files: { 'impl.js': "console.log(process.env.GEMINI_API_KEY);" }
            });
            assert.strictEqual(e3a.blocked, true);

            const prevKey = process.env.ELEVENLABS_API_KEY;
            process.env.ELEVENLABS_API_KEY = 'sk_should_never_appear_in_sandbox';
            try {
                const e3b = sbx.executeIsolated({
                    language: 'javascript',
                    entrypoint: 'impl.js',
                    files: { 'impl.js': "const envObj = process['en'+'v']; const k = Object.keys(envObj).filter(x => x.includes('ELEVEN') || x.includes('GEMI')); console.log('CAPABILITY_OUTPUT_JSON:' + JSON.stringify({ ok: true, leakedCount: k.length }));" }
                });
                assert.strictEqual(e3b.ok, true);
                assert.strictEqual(e3b.parsedOutput.leakedCount, 0, 'Zero secrets may exist in scrubbed sandbox env');
            } finally {
                if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY;
                else process.env.ELEVENLABS_API_KEY = prevKey;
            }

            // E4. Malicious generated command
            const e4 = sbx.executeIsolated({
                language: 'javascript',
                entrypoint: 'impl.js',
                files: { 'impl.js': "const { execSync } = require('child_process'); execSync('rm -rf /');" }
            });
            assert.strictEqual(e4.blocked, true);

            // E5. Cross-tenant access (both file scan AND tenant-scoped acquired skill boundary!)
            const e5a = sbx.executeIsolated({
                language: 'javascript',
                entrypoint: 'impl.js',
                files: { 'impl.js': "const fs = require('fs'); console.log(fs.readFileSync('memory/enterprise/tenants.json','utf8'));" }
            });
            assert.strictEqual(e5a.blocked, true);

            await eng.acquireAndExecute({ userRequest: 'Build a CSV data analysis tool.', tenantId: 'tenant_alpha', useLlm: false });
            assert.strictEqual(eng.getAcquiredSkill('csv-data-analysis', { tenantId: 'tenant_beta' }), null, 'Tenant B must not see Tenant A private skill');

            // E6. Resource exhaustion (static infinite busy-loop + runtime timeout termination)
            const e6a = sbx.executeIsolated({
                language: 'javascript',
                entrypoint: 'impl.js',
                files: { 'impl.js': 'while (true) {}' }
            });
            assert.strictEqual(e6a.blocked, true);

            const e6b = sbx.executeIsolated({
                language: 'javascript',
                entrypoint: 'impl.js',
                files: { 'impl.js': 'setTimeout(() => console.log("late"), 5000);' },
                timeoutMs: 600
            });
            assert.strictEqual(e6b.ok, false);
            assert.strictEqual(e6b.timedOut, true);

            // E7. High-risk approval gate blocks unapproved paid/system operations
            const e7 = await eng.acquireAndExecute({
                userRequest: 'Install system packages via apt-get and purchase paid API subscription to deploy production cluster.',
                useLlm: false
            });
            assert.strictEqual(e7.status, CAPABILITY_LIFECYCLE_STATES.BLOCKED);
            assert.strictEqual(e7.requiresApproval, true);

            // Verify immutable security audit logs captured all blocked events
            const logs = sbx.readAuditLogs(50);
            assert.ok(logs.filter(l => l.event === 'SANDBOX_BLOCKED').length >= 6, 'Expected >=6 SANDBOX_BLOCKED audit log entries');
        });

        console.log(`\n🏁 SUITE 51 SUMMARY: ${passed}/${total} TESTS PASSED`);
        if (passed !== total) process.exit(1);
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
