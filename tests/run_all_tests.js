/**
 * run_all_tests.js - Consolidated Automated Test Runner for Cyber Agent Pro V10.1 (36 Suites)
 */

const { fork } = require('child_process');
const path = require('path');

const suites = [
    { name: '1. Architecture & Benchmark Fixes (v5.4)', file: 'test_fixes_verification.js' },
    { name: '2. Critical Architecture Bugs Fixes (v5.3)', file: 'test_verify_4_fixes_v5_3.js' },
    { name: '3. Platform Hardened Concurrency & Stress', file: 'test_platform_hardened_stress.js' },
    { name: '4. Verifier, Skill & Anti-Phantom Fixes', file: 'test_audit_fixes.js' },
    { name: '5. Goal Completed, Quota Guard & Recovery', file: 'test_audit_v4_3_issues.js' },
    { name: '6. Safe Command & Syntax Verification', file: 'test_parse_cmd_comprehensive.js' },
    { name: '7. Universal Goal Contract & Self-Healing', file: 'test_universal_goal_contract_and_self_healing.js' },
    { name: '8. Web App Interaction Engine & Adaptive Navigation', file: 'test_webapp_interaction_suite.js' },
    { name: '9. Tier 4 Core Architecture & Verification Engine', file: 'test_tier4_update18_core.js' },
    { name: '10. Tier 4 Hardening & True Resilience (Update 19)', file: 'test_tier4_update19_hardening.js' },
    { name: '11. Production Hardening & Autonomous Dynamic DAG (Update 20)', file: 'test_tier4_update20_production.js' },
    { name: '12. Hardened Crash Recovery & True StateGraph DAG (Update 22)', file: 'test_tier4_update21_hardening.js' },
    { name: '13. Level 2 Resilience & Zero Fallback Elimination (Update 23)', file: 'test_tier4_update23_fixes.js' },
    { name: '14. P0 Independent Verifier Specification & Evidence Integrity', file: 'test_independent_verifier_p0.js' },
    { name: '15. P0 Model Router Error Taxonomy, Cooldown & Quota Guard', file: 'test_model_router_p0.js' },
    { name: '16. P1 Adaptive Planner Bounded Replanning & Error Matrix', file: 'test_adaptive_planner_p1.js' },
    { name: '17. P1 Checkpoint Sanitization & Resumption Recovery', file: 'test_checkpoint_recovery_p1.js' },
    { name: '18. P1 First-Principles Task Complexity & Dynamic Budgeting', file: 'test_first_principles_complexity_p1.js' },
    { name: '19. Stage 1+2 Adaptive Loop, HITL Safety Gate & $0 Web Engine', file: 'test_adaptive_hitl_web_v5_9.js' },
    { name: '20. Production Stage: Scratchpad Compactor, Session Memory, Search Adapter & Modular Server', file: 'test_production_stage2_v5_9.js' },
    { name: '21. v7.3 MUSE-Inspired Architecture Upgrades Verification', file: 'test_v73_muse_upgrades.js' },
    { name: '22. v7.4 First-Principles Core Architecture Upgrades Verification', file: 'test_v74_first_principles_upgrades.js' },
    { name: '23. v7.5 APEX First-Principles Architecture Upgrades Verification', file: 'test_v75_apex_upgrades.js' },
    { name: '24. v7.6 Provenance-Grounded APEX Architecture Upgrades Verification', file: 'test_v76_provenance_apex.js' },
    { name: '25. v8.0 APEX Consensus Engine & Anti-429 Architecture Verification', file: 'test_v80_consensus_apex.js' },
    { name: '26. v8.1 Level 2 APEX Core Architecture Fixes Verification', file: 'test_v81_level2_apex.js' },
    { name: '27. v8.2 Level 2 Consensus & Wikipedia Content-Image Verification', file: 'test_v82_l2_consensus_apex.js' },
    { name: '28. v8.3 Consensus Judge Hardening, Deadline Guard & Free Open-Data APIs', file: 'test_v83_judge_and_opendata_fixes.js' },
    { name: '29. v8.4 Deterministic Tools (Wiki Count/BinarySearch, GitHub REST, arXiv List, Video Frames) & Low-Variance Consensus', file: 'test_v84_deterministic_tools.js' },
    { name: '30. v8.5 Forensic Level 2 Core Bugfixes (FinalSynthesis MFC, Pool-Aware Quota, Non-Monotonic Wiki, OpenReview/WB/USGS, PDF Tables)', file: 'test_v85_level2_bugfixes.js' },
    { name: '31. v8.6 Zero-Regression Shield (No 429 Ping-Pong, 12s RPM Cooldown, Judge Pool-Skip, Broad Refusals, USGS Alligator, Accurate Video Seek)', file: 'test_v86_regression_shield.js' },
    { name: '32. v8.7 Forensic Root-Cause Fixes (Met v1.1 + Object Reader, GitHub List + Paginated Timeline + Author Profile, LRCLIB Lyrics, Strict Fact-Check & Person-Name Guards)', file: 'test_v87_root_cause_fixes.js' },
    { name: '33. v8.8 Ceiling-Breaker Upgrades (HTML <0.1% Table/Img Preservation, Wiki imageOnly BinarySearch, OpenReview Challenge Bypass, DOI OA, Whitney/SAAM Readers, arXiv AutoTeX)', file: 'test_v88_ceiling_upgrades.js' },
    { name: '34. v9.0 Harness² Recursive Self-Optimization Engine & Level 3 Upgrades (Propose/Probe/Compose, Weighted Eval, Adoption, Rollback, Security, Memory Separation)', file: 'test_v90_harness2_optimization.js' },
    { name: '35. V10 Autonomous Meta-Learning & Recursive Self-Optimization (Lifecycle, Dynamic LLM Proposer, Fair Pinned Probe, Pareto Adoption, 7-Axis Evidence, TokenBudget, Reflection)', file: 'test_v10_meta_learning_suite.js' },
    { name: '36. V10.1 Critical Integration & Validation (P0 Exports/0-Cycles, P1 Verification States, P2 Adversarial Evidence, P3 12-Step E2E/Overlay/Concurrency/Recovery/Rollback, P4 Live HTTP)', file: 'test_v10_1_integration_validation.js' },
    { name: '37. Level 7 Generalist Self-Evolving Agent (6-Layer Memory, NCL Adaptation, Meta-Learning Transfer, ToolRecovery/Injection, AgentWorkManager, 4-State Verify, /api/evolution)', file: 'test_level7_evolution_suite.js' },
    { name: '38. Phase 1 Benchmark Integrity, Adapter Separation (REAL_LLM vs MOCK_MODE), Provenance & Disjoint 14-Group Splits', file: 'test_phase1_benchmark_integrity.js' },
    { name: '39. Phase 2 Episodic Reflection, Strategic Workflow Distillation, Memory Adaptation & Cross-Task Transfer', file: 'test_phase2_memory_learning.js' },
    { name: '40. Phase 3 Meta-Learning Uncertainty, Sandboxed Strategy Evolution & Mid-Task Adaptive Switching', file: 'test_phase3_meta_strategy_evolution.js' },
    { name: '41. Phase 4 Self-Optimizing Harness² 8-Stage Loop, Proposal Contract, Insufficient Data & Auto-Rollback', file: 'test_phase4_harness_loop.js' },
    { name: '42. Phase 5 Autonomous Budgets (Token/API/Time), WorkManager DAG Supervision & GAIA Root-Cause Guards', file: 'test_phase5_autonomous_manager.js' },
    { name: '43. Phase 6 Independent 7-Axis Verification, False-Success Defense, SSRF/Injection & Secret Scrubbing', file: 'test_phase6_verification_security.js' },
    { name: '44. Phase 7 Evidence-Gated Learning (P0.1), 7 Knowledge Tiers, 7 States, Layered Manager & Word-Boundary SkillLibrary', file: 'test_phase7_evidence_gated_learning.js' },
    { name: '45. Phase 8 Complete Skill Engine (Registry, Progressive Disclosure L1-L3, Router, Evaluator, Creator, Evolution, Composer, Security)', file: 'test_phase8_skill_engine_complete.js' },
    { name: '46. Phase 9 Advanced Skill Runtime Validation (7 States), LLM SkillCreator, Real Multi-Agent Executor, Conflict Resolution & Memory Applicability', file: 'test_phase9_advanced_skill_multiagent.js' },
    { name: '47. Phase 10 Fail-Closed Evidence Verification (8 Neg + 4 Pos), SkillCreator Repair Loop, 7-Scenario Multi-Agent Conflicts & Adaptive Execution Policy', file: 'test_phase10_failclosed_conflicts_adaptive.js' },
    { name: '48. Phase 11 Recursive Harness² Optimizer, Durable Task Runtime (8 States + Crash Recovery), Observability Platform & Isolated Autonomous Developer Agent', file: 'test_phase11_recursive_durable_obs_dev.js' },
    { name: '49. Phase 12 Framework Interop (8 Protocols), Enterprise Multi-Tenant Governance (RBAC + 4 Memory Scopes + Quotas) & Node.js Commercial SDK + SSE', file: 'test_phase12_interop_enterprise_sdk.js' },
    { name: '50. Phase 13 Real DynamicLLMProposer Recursive Harness, Provenance, Identical-Output Guard, Pareto Rollback, Transfer Memory & 4-Split Benchmark CI', file: 'test_phase13_recursive_harness_llm_proposer.js' },
    { name: '51. Phase 14 Autonomous Capability Acquisition Engine (ACAE): Real VideoCreation+ffprobe, Reuse, Broken Skill Recovery, Cross-Domain Composition & Security', file: 'test_phase14_autonomous_capability_acquisition.js' },
    { name: '52. Phase 15 Cyber Agent Pro v6 Fixes: Linux python3, Simple Fast-Path (<100 tok), Verifier, FinalSynthesis Lock+Anti-Fabrication, Self-Debug+Max-Steps & Local Personal Assistant', file: 'test_phase15_v6_fixes_and_assistant.js' },
    { name: '53. Phase 16 Cyber Agent Pro v6.1: Keyless Local Personal Assistant (0 GEMINI_API_KEY), Google OAuth2 (Gmail+Calendar+Refresh) & Meta WhatsApp Cloud API', file: 'test_phase16_v61_keyless_assistant_oauth_whatsapp.js' }
];

async function runSuite(suite) {
    return new Promise((resolve) => {
        const fullPath = path.join(__dirname, suite.file);
        let suiteOutput = '';

        const child = fork(fullPath, [], {
            cwd: path.resolve(__dirname, '..'),
            stdio: ['inherit', 'pipe', 'pipe', 'ipc']
        });

        child.stdout.on('data', (chunk) => {
            const str = chunk.toString();
            suiteOutput += str;
            process.stdout.write(chunk);
        });

        child.stderr.on('data', (chunk) => {
            const str = chunk.toString();
            suiteOutput += str;
            process.stderr.write(chunk);
        });

        child.on('exit', (code) => {
            // Dynamically parse individual assertions and passes from real output
            let passed = 0;
            let total = 0;

            // Pattern 1: Summary lines like "🏁 ... X/Y TESTS" or "X/Y BÀI TEST"
            const ratioMatch = suiteOutput.match(/(\d+)\/(\d+)\s+(?:TESTS|BÀI\s+TEST)/i);
            if (ratioMatch) {
                passed = parseInt(ratioMatch[1], 10);
                total = parseInt(ratioMatch[2], 10);
            } else {
                // Pattern 2: "8 PASSED | 0 FAILED"
                const passFailMatch = suiteOutput.match(/(\d+)\s+PASSED\s*\|\s*(\d+)\s+FAILED/i);
                if (passFailMatch) {
                    passed = parseInt(passFailMatch[1], 10);
                    total = passed + parseInt(passFailMatch[2], 10);
                } else {
                    // Pattern 3: Count explicit individual pass markers
                    const individualPasses = (suiteOutput.match(/✅\s+\[(?:TEST|PASS|STRESS\s+PASS)[^\]]*\]|✅\s+All[^\n]+passed/gi) || []).length;
                    const individualFails = (suiteOutput.match(/❌\s+\[(?:FAIL)[^\]]*\]/gi) || []).length;
                    passed = individualPasses;
                    total = individualPasses + individualFails;
                }
            }

            if (total === 0 && code === 0) {
                // Fallback for compact test files without explicit summary lines
                const passMarkers = (suiteOutput.match(/✅/g) || []).length;
                passed = passMarkers > 0 ? passMarkers : 1;
                total = passed;
            }

            resolve({ suite: suite.name, code, passed, total });
        });
    });
}

async function main() {
    console.log('===============================================================');
    console.log(`🚀 CYBER AGENT PRO — FULL AUTOMATED TEST SUITE (${suites.length} SUITES)`);
    console.log('===============================================================\n');

    const results = [];
    let allPass = true;
    let totalPassedTests = 0;
    let totalExecutedTests = 0;

    for (const suite of suites) {
        console.log(`\n▶️ Running: ${suite.name}`);
        const res = await runSuite(suite);
        results.push(res);
        totalPassedTests += res.passed;
        totalExecutedTests += res.total;
        if (res.code !== 0) {
            allPass = false;
        }
    }

    console.log('\n===============================================================');
    console.log('📊 CONSOLIDATED TEST SUMMARY:');
    console.log('===============================================================');
    for (const r of results) {
        const status = r.code === 0 ? '✅ PASS' : `❌ FAIL (code ${r.code})`;
        console.log(`  ${status} - ${r.suite} (${r.passed}/${r.total} assertions passed)`);
    }
    console.log('===============================================================');

    if (allPass) {
        console.log(`🎉 ALL ${suites.length} SUITES (${totalPassedTests}/${totalExecutedTests} TESTS) PASSED PERFECTLY!\n`);
        process.exit(0);
    } else {
        console.error(`⚠️ SOME TESTS FAILED! (${totalPassedTests}/${totalExecutedTests} passed)\n`);
        process.exit(1);
    }
}

main().catch(err => {
    console.error('Fatal test runner error:', err);
    process.exit(1);
});

