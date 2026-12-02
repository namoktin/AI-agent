/**
 * scripts/run_harness2_live_benchmark.js
 * Executes a real end-to-end Baseline vs Candidate Harness² optimization cycle using the live
 * AgentOrchestrator + ToolExecutor + Gemini models and writes an empirical comparison report.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const envPath = path.join(ROOT, '.env');
if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
            const eq = trimmed.indexOf('=');
            if (eq > 0) {
                const k = trimmed.slice(0, eq).trim();
                const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
                if (!process.env[k]) process.env[k] = v;
            }
        }
    });
}
const { getOrchestrator } = require(path.join(ROOT, 'services/server_context'));
const { HarnessRegistry, HarnessOptimizer } = require(path.join(ROOT, 'core/harness'));

async function main() {
    process.env.TTS_PROVIDER = 'google';
    const { globalOrchestrator } = getOrchestrator();
    const runDir = path.join(ROOT, 'memory', 'harness', 'live_benchmark_runs', `bench_${Date.now()}`);
    fs.mkdirSync(runDir, { recursive: true });

    const registry = new HarnessRegistry(runDir);
    const optimizer = new HarnessOptimizer({
        baseDir: runDir,
        registry,
        verifier: globalOrchestrator.verifier,
        skillLibrary: globalOrchestrator.skillLibrary,
        adoptionPolicy: {
            minRunsRequired: 2,
            minWeightedGain: 0.25
        },
        triggerPolicy: { cooldownMs: 0 }
    });

    // Real multi-category benchmark tasks (no mocks) executed cleanly through AgentOrchestrator
    const tasks = [
        {
            id: 'live_coding_lru',
            category: 'coding_tasks',
            domain: 'coding',
            prompt: 'Write a concise Python implementation of an LRU Cache with O(1) get/put supporting capacity=0, run an assertion test via RUN_CODE confirming eviction order, and explain its time complexity.',
            expectedComponents: ['get', 'put', 'capacity', 'assert'],
            requiresCodeBlock: true,
            requireEvidence: true,
            tokenBudget: 8000,
            latencyBudgetMs: 90000
        },
        {
            id: 'live_error_recovery_support',
            category: 'error_recovery',
            domain: 'error_recovery',
            prompt: 'Analyze why an autonomous tool loop hitting transient HTTP 503 + truncated large file artifacts fails without fallback, and list the concrete recovery pipeline steps (model pivot, SEARCH_ARTIFACT co-occurrence, printed-vs-PDF offset) with exact verification.',
            expectedComponents: ['503', 'SEARCH_ARTIFACT', 'fallback', 'verify'],
            requireEvidence: false,
            tokenBudget: 6000,
            latencyBudgetMs: 90000
        }
    ];

    const liveExecutor = async (isolatedEnv, benchTask, runIndex) => {
        const t0 = Date.now();
        const taskId = `h2_live_${isolatedEnv.candidateId}_${benchTask.id}_r${runIndex}_${Date.now()}`;
        const r = await globalOrchestrator.execute(benchTask.prompt, {
            taskId,
            executionMode: 'adaptive',
            harnessOverride: isolatedEnv,
            maxToolIterations: Math.min(isolatedEnv.controlInvariants.maxToolIterations || 8, 8),
            taskBudgetMs: 90000,
            benchmark: true
        });
        const dt = Date.now() - t0;
        const toolCalls = (r.executionLog || [])
            .filter(entry => entry && entry.tool)
            .map(entry => ({ name: entry.tool, args: entry.args || {} }));
        return {
            success: Boolean(r.success),
            output: String(r.result || ''),
            result: String(r.result || ''),
            latencyMs: dt,
            tokenUsage: r.stats?.taskUsage || { totalTokens: Number(r.stats?.totalTokens || 0) },
            toolCalls,
            evidence: toolCalls.length > 0 ? [{ source: 'live_tool_execution', count: toolCalls.length }] : [],
            verification: r.verification || null,
            errors: r.error ? [r.error] : []
        };
    };

    const report = await optimizer.runOptimizationCycle({
        trace: {
            domain: 'coding',
            qualityScore: 68,
            output: 'Output lacked explicit verification or code check on prior attempt.',
            toolCalls: [],
            requiresCodeBlock: true,
            errors: ['503 transient failure']
        },
        tasks,
        executor: liveExecutor,
        controlInvariants: {
            model: process.env.GEMINI_MODEL || 'gemini-3.5-flash',
            maxToolIterations: 8,
            toolBudget: 8,
            timeoutMs: 90000,
            runsPerTask: 2
        },
        maxConcurrency: 1,
        sequentialRounds: 1,
        policyOverrides: { minRunsRequired: 2, minWeightedGain: 0.25 },
        sessionId: 'live_bench_v90'
    });

    const outPath = path.join(ROOT, 'memory', 'harness', 'live_benchmark_report.json');
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify({
        savedReport: outPath,
        durationMs: report.durationMs,
        activeVersion: report.activeVersion,
        totalOptimizationTokensSpent: report.totalOptimizationTokensSpent,
        roundSummary: report.rounds[0]
    }, null, 2));
}

main()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('❌ Live benchmark error:', err);
        process.exit(1);
    });
