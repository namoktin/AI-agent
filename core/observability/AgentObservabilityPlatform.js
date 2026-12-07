/**
 * core/observability/AgentObservabilityPlatform.js
 * Framework-Independent Agent Observability, Distributed Tracing & Evaluation Platform (inspired by LangSmith):
 *  - Hierarchical Distributed Traces: runId, traceId, parentRunId, agentId, taskId, model, provider,
 *    skill, tool, inputs, outputs, tokenUsage, estimatedCostUsd, latencyMs, retryCount,
 *    stateTransitions, errors, evidence, userFeedback
 *  - Dataset Manager (versioned train/val/holdout datasets)
 *  - Offline / Online / Regression Evaluator with deterministic-first verification, calibrated judge hook,
 *    explicit rubricVersion & evaluatorVersion, Experiment Comparison, and Release Gates
 *  - Continuous Improvement Loop: TRACE -> CLUSTER FAILURE -> IDENTIFY ROOT CAUSE -> PROPOSE -> EXPERIMENT -> EVALUATE -> ADOPT/REJECT
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteJson, readJsonSafe } = require('../harness/HarnessLifecycle');

const EVALUATOR_VERSION = 'cyber-eval-v2.0.0';
const DEFAULT_COST_PER_1M_TOKENS = 0.12;

function round4(n) {
    return Math.round((Number(n) || 0) * 10000) / 10000;
}

class AgentObservabilityPlatform {
    /**
     * @param {string} baseDir
     * @param {object} [options]
     */
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.obsDir = path.resolve(options.obsDir || path.join(this.baseDir, 'memory', 'observability'));
        this.tracesPath = path.join(this.obsDir, 'traces.jsonl');
        this.datasetsPath = path.join(this.obsDir, 'datasets.json');
        this.experimentsPath = path.join(this.obsDir, 'experiments.json');
        this.feedbackPath = path.join(this.obsDir, 'feedback.json');
        fs.mkdirSync(this.obsDir, { recursive: true });
    }

    /**
     * Start a new hierarchical run span (root or child).
     */
    startRun({
        runId = null,
        traceId = null,
        parentRunId = null,
        tenantId = 'default',
        agentId = 'orchestrator',
        taskId = null,
        runType = 'chain', // chain | llm | tool | skill | multi_agent | verification
        name = 'agent_execution',
        model = null,
        provider = null,
        skill = null,
        tool = null,
        inputs = null
    } = {}) {
        const rid = runId || `run_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const tid = traceId || `tr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        return {
            runId: rid,
            traceId: tid,
            parentRunId: parentRunId || null,
            tenantId,
            agentId,
            taskId: taskId || rid,
            runType,
            name,
            model,
            provider,
            skill,
            tool,
            inputs: inputs ? (typeof inputs === 'string' ? inputs.slice(0, 1200) : inputs) : null,
            outputs: null,
            tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            estimatedCostUsd: 0,
            costNote: 'Estimated API token cost (not actual provider invoice)',
            latencyMs: 0,
            retryCount: 0,
            stateTransitions: [{ state: 'STARTED', at: new Date().toISOString() }],
            errors: [],
            evidence: null,
            userFeedback: null,
            startedAt: new Date().toISOString(),
            _startMs: Date.now(),
            endedAt: null,
            status: 'RUNNING'
        };
    }

    /**
     * Complete and durably persist a run span into traces.jsonl.
     */
    endRun(span, {
        status = 'COMPLETED',
        outputs = null,
        model = undefined,
        provider = undefined,
        skill = undefined,
        tool = undefined,
        tokenUsage = null,
        retryCount = 0,
        errors = [],
        evidence = null,
        extraTransitions = []
    } = {}) {
        if (!span) return null;
        const endMs = Date.now();
        const totalTok = Number(tokenUsage?.totalTokens ?? tokenUsage ?? span.tokenUsage?.totalTokens ?? 0);
        const promptTok = Number(tokenUsage?.promptTokens ?? span.tokenUsage?.promptTokens ?? 0);
        const compTok = Number(tokenUsage?.completionTokens ?? span.tokenUsage?.completionTokens ?? 0);

        const finalized = {
            ...span,
            model: model !== undefined ? model : span.model,
            provider: provider !== undefined ? provider : span.provider,
            skill: skill !== undefined ? skill : span.skill,
            tool: tool !== undefined ? tool : span.tool,
            outputs: outputs ? (typeof outputs === 'string' ? outputs.slice(0, 1600) : outputs) : null,
            tokenUsage: { promptTokens: promptTok, completionTokens: compTok, totalTokens: totalTok },
            estimatedCostUsd: Math.round((totalTok / 1e6) * DEFAULT_COST_PER_1M_TOKENS * 1e6) / 1e6,
            latencyMs: Math.max(0, endMs - (span._startMs || endMs)),
            retryCount: Number(retryCount || span.retryCount || 0),
            errors: Array.isArray(errors) ? errors : (errors ? [String(errors)] : []),
            evidence: evidence || span.evidence || null,
            stateTransitions: [
                ...(span.stateTransitions || []),
                ...(Array.isArray(extraTransitions) ? extraTransitions : []),
                { state: status, at: new Date().toISOString() }
            ],
            status,
            endedAt: new Date().toISOString()
        };
        delete finalized._startMs;

        fs.appendFileSync(this.tracesPath, `${JSON.stringify(finalized)}\n`, 'utf8');
        return finalized;
    }

    /**
     * Record a complete execution trace hierarchy (parent task + child skill/tool/sub-agent spans).
     */
    recordExecutionTrace({
        tenantId = 'default',
        taskId,
        userRequest,
        result = {},
        latencyMs = 0,
        model = null,
        provider = null,
        tokenUsage = null,
        skillsUsed = null,
        toolCalls = null,
        verificationReport = null
    } = {}) {
        const effSkills = Array.isArray(skillsUsed)
            ? skillsUsed
            : (result?.skillExecution?.selectedSkills || []).map(s => s.id);
        const effTools = Array.isArray(toolCalls)
            ? toolCalls
            : (Array.isArray(result?.toolCalls) ? result.toolCalls : []);
        const effVer = verificationReport || result?.verificationReport || null;
        const root = this.startRun({
            tenantId,
            agentId: 'orchestrator',
            taskId,
            runType: 'chain',
            name: 'AgentOrchestrator.execute',
            model: model || result?.modelUsed || null,
            provider: provider || result?.provider || null,
            skill: effSkills.length > 0 ? effSkills.join(',') : null,
            inputs: String(userRequest || '').slice(0, 1000)
        });
        root._startMs = Date.now() - Math.max(0, Number(latencyMs || 0));

        const children = [];
        // Child spans for active skills
        for (const skId of effSkills.slice(0, 10)) {
            const sp = this.startRun({
                traceId: root.traceId,
                parentRunId: root.runId,
                tenantId,
                agentId: 'skill_engine',
                taskId,
                runType: 'skill',
                name: `skill:${skId}`,
                skill: skId
            });
            children.push(this.endRun(sp, {
                status: result?.success === false ? 'FAILED' : 'COMPLETED',
                evidence: { verified: Boolean(effVer?.evidenceVerified), score: effVer?.evidenceScore ?? null }
            }));
        }

        // Child spans for tool calls
        for (const tc of effTools.slice(0, 20)) {
            const sp = this.startRun({
                traceId: root.traceId,
                parentRunId: root.runId,
                tenantId,
                agentId: tc.agentId || 'developer',
                taskId,
                runType: 'tool',
                name: `tool:${tc.name || tc.tool || 'unknown'}`,
                tool: tc.name || tc.tool || 'unknown',
                inputs: tc.args || null
            });
            children.push(this.endRun(sp, {
                status: tc.success === false ? 'FAILED' : 'COMPLETED',
                outputs: String(tc.outputSnippet || tc.output || '').slice(0, 400),
                errors: tc.error ? [tc.error] : []
            }));
        }

        // Child spans for multi-agent specialist executions
        for (const ag of (result?.multiAgentExecution?.agentResults || [])) {
            const sp = this.startRun({
                traceId: root.traceId,
                parentRunId: root.runId,
                tenantId,
                agentId: ag.agentId,
                taskId,
                runType: 'multi_agent',
                name: `specialist:${ag.agentId}`,
                skill: ag.skillId,
                inputs: ag.contract?.assignedTask?.slice(0, 400) || null
            });
            children.push(this.endRun(sp, {
                status: ag.success ? 'COMPLETED' : 'FAILED',
                outputs: String(ag.output || '').slice(0, 500),
                tokenUsage: { totalTokens: Number(ag.tokens || 0) },
                errors: ag.error ? [ag.error] : [],
                evidence: { verified: Boolean(ag.evidenceVerified), score: ag.evidenceScore }
            }));
        }

        const usageSrc = tokenUsage || result?.stats?.taskUsage || {};
        const totalTok = Number(usageSrc.totalTokens || result?.stats?.totalTokens || 0);
        const finalizedRoot = this.endRun(root, {
            status: result?.success === false ? 'FAILED' : 'COMPLETED',
            outputs: String(result?.result || result?.output || '').slice(0, 1200),
            tokenUsage: {
                promptTokens: Number(usageSrc.promptTokens || 0),
                completionTokens: Number(usageSrc.completionTokens || usageSrc.candidatesTokens || 0),
                totalTokens: totalTok
            },
            errors: result?.error ? [result.error] : [],
            evidence: {
                verified: Boolean(effVer?.evidenceVerified),
                score: effVer?.evidenceScore ?? null,
                states7: result?.states7 || null
            }
        });

        return { traceId: finalizedRoot.traceId, rootRun: finalizedRoot, childRuns: children };
    }

    /**
     * Query trace spans and reconstruct full parent -> children hierarchy.
     */
    listTraces({ tenantId = null, traceId = null, limit = 100 } = {}) {
        if (!fs.existsSync(this.tracesPath)) return [];
        const lines = fs.readFileSync(this.tracesPath, 'utf8').split(/\r?\n/).filter(Boolean);
        const spans = [];
        for (const ln of lines) {
            try {
                const obj = JSON.parse(ln);
                if (tenantId && obj.tenantId !== tenantId) continue;
                if (traceId && obj.traceId !== traceId) continue;
                spans.push(obj);
            } catch (_) {}
        }
        return spans.slice(-limit);
    }

    getTraceTree(traceId, { tenantId = null } = {}) {
        const spans = this.listTraces({ traceId, tenantId, limit: 500 });
        if (spans.length === 0) return null;
        const root = spans.find(s => !s.parentRunId) || spans[0];
        const children = spans.filter(s => s.parentRunId === root.runId);
        return { traceId, root, children, totalSpans: spans.length };
    }

    /**
     * Attach human review feedback to a specific run/trace.
     */
    recordUserFeedback({ traceId, runId, rating, accepted, comment = '', reviewer = 'human' } = {}) {
        const store = readJsonSafe(this.feedbackPath, { feedback: [] });
        const list = Array.isArray(store?.feedback) ? store.feedback : [];
        const entry = {
            feedbackId: `fb_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            traceId,
            runId,
            rating: Number(rating),
            accepted: Boolean(accepted),
            comment,
            reviewer,
            at: new Date().toISOString()
        };
        list.push(entry);
        atomicWriteJson(this.feedbackPath, { updatedAt: entry.at, feedback: list.slice(-500) });
        return entry;
    }

    // --- Dataset Management & Deterministic-First Evaluation Platform ---
    createDataset({ datasetId, name, split = 'holdout', items = [], description = '' } = {}) {
        if (!datasetId || !Array.isArray(items)) throw new Error('createDataset requires datasetId and items[]');
        const store = readJsonSafe(this.datasetsPath, { datasets: {} });
        const datasets = store?.datasets || {};
        datasets[datasetId] = {
            datasetId,
            name: name || datasetId,
            split,
            description,
            itemCount: items.length,
            items,
            updatedAt: new Date().toISOString()
        };
        atomicWriteJson(this.datasetsPath, { updatedAt: new Date().toISOString(), datasets });
        return datasets[datasetId];
    }

    getDataset(datasetId) {
        return readJsonSafe(this.datasetsPath, { datasets: {} })?.datasets?.[datasetId] || null;
    }

    /**
     * Run Offline / Regression Evaluation on a versioned Dataset.
     * Enforces deterministic verification FIRST; uses calibrated judge ONLY when no deterministic check exists.
     */
    async evaluateDataset({
        experimentName,
        datasetId,
        executor,
        calibratedJudge = null,
        rubricVersion = 'rubric-v1.0',
        baselineExperimentId = null,
        releaseGate = { minPassRate: 0.75, minVerifiedRate: 0.70, maxRegressionRate: 0.05 }
    } = {}) {
        const ds = this.getDataset(datasetId);
        if (!ds) throw new Error(`Dataset not found: ${datasetId}`);
        if (typeof executor !== 'function') throw new Error('evaluateDataset requires executor(item)');

        const expId = `exp_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
        const results = [];
        for (const item of ds.items) {
            const t0 = Date.now();
            const out = await executor(item);
            const outputText = String(out?.output || out?.result || '');

            // Deterministic verification FIRST (NEVER let LLM judge silently override deterministic checks!)
            let passed = false;
            let evalMethod = 'DETERMINISTIC';
            if (typeof item.deterministicCheck === 'function') {
                passed = Boolean(item.deterministicCheck(outputText, out));
            } else if (item.expectedExact !== undefined) {
                passed = outputText.trim().toLowerCase() === String(item.expectedExact).trim().toLowerCase();
            } else if (item.expectedRegex) {
                passed = new RegExp(item.expectedRegex, 'i').test(outputText.trim());
            } else if (item.expectedSubstring) {
                passed = outputText.toLowerCase().includes(String(item.expectedSubstring).toLowerCase());
            } else if (typeof item.expectedNumber === 'number') {
                const nums = (outputText.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
                passed = nums.some(n => Math.abs(n - item.expectedNumber) <= Number(item.tolerance ?? 0.05));
            } else if (typeof calibratedJudge === 'function') {
                const j = await calibratedJudge({ item, output: outputText, rubricVersion });
                passed = Boolean(j?.passed);
                evalMethod = 'CALIBRATED_LLM_JUDGE';
            } else {
                passed = false;
                evalMethod = 'NO_VERIFIER_FAIL_CLOSED';
            }

            results.push({
                itemId: item.id,
                passed,
                evidenceVerified: Boolean(out?.evidenceVerified),
                evidenceScore: typeof out?.evidenceScore === 'number' ? out.evidenceScore : null,
                evalMethod,
                tokens: Number(out?.tokens || 0),
                latencyMs: Number(out?.latencyMs ?? (Date.now() - t0))
            });
        }

        const n = results.length;
        const passRate = n > 0 ? round4(results.filter(r => r.passed).length / n) : 0;
        const verifiedRate = n > 0 ? round4(results.filter(r => r.passed && r.evidenceVerified).length / n) : 0;
        const avgTokens = n > 0 ? Math.round(results.reduce((s, r) => s + r.tokens, 0) / n) : 0;
        const avgLatencyMs = n > 0 ? Math.round(results.reduce((s, r) => s + r.latencyMs, 0) / n) : 0;

        // Regression detection vs baselineExperimentId
        const expStore = readJsonSafe(this.experimentsPath, { experiments: {} });
        const experiments = expStore?.experiments || {};
        let regressionRate = 0;
        if (baselineExperimentId && experiments[baselineExperimentId]) {
            const baseMap = new Map((experiments[baselineExperimentId].results || []).map(r => [r.itemId, Boolean(r.passed)]));
            let basePassed = 0, regressed = 0;
            for (const r of results) {
                if (baseMap.get(r.itemId) === true) {
                    basePassed++;
                    if (!r.passed) regressed++;
                }
            }
            regressionRate = basePassed > 0 ? round4(regressed / basePassed) : 0;
        }

        const gateFailures = [];
        if (passRate < releaseGate.minPassRate) gateFailures.push(`passRate ${passRate} < ${releaseGate.minPassRate}`);
        if (verifiedRate < releaseGate.minVerifiedRate) gateFailures.push(`verifiedRate ${verifiedRate} < ${releaseGate.minVerifiedRate}`);
        if (regressionRate > releaseGate.maxRegressionRate) gateFailures.push(`regressionRate ${regressionRate} > ${releaseGate.maxRegressionRate}`);

        const experiment = {
            experimentId: expId,
            experimentName: experimentName || expId,
            datasetId,
            evaluatorVersion: EVALUATOR_VERSION,
            rubricVersion,
            baselineExperimentId,
            timestamp: new Date().toISOString(),
            metrics: { passRate, verifiedRate, regressionRate, avgTokens, avgLatencyMs, totalItems: n },
            releaseGatePassed: gateFailures.length === 0,
            gateFailures,
            results
        };
        experiments[expId] = experiment;
        atomicWriteJson(this.experimentsPath, { updatedAt: experiment.timestamp, experiments });
        return experiment;
    }

    /**
     * Continuous Improvement Diagnostics:
     *   TRACE -> CLUSTER FAILURE -> IDENTIFY ROOT CAUSE -> PROPOSE IMPROVEMENT
     */
    clusterTraceFailures({ tenantId = null, limit = 200 } = {}) {
        const spans = this.listTraces({ tenantId, limit });
        const failed = spans.filter(s =>
            s.status === 'FAILED'
            || (Array.isArray(s.errors) && s.errors.length > 0)
            || (s.runType === 'chain' && s.evidence && s.evidence.verified === false)
        );
        const clusters = new Map();
        for (const sp of failed) {
            const errKey = sp.errors?.[0]
                ? String(sp.errors[0]).slice(0, 60)
                : (sp.evidence?.verified === false ? 'unverified_evidence_output' : 'execution_failure');
            const key = `${sp.runType}::${sp.skill || sp.tool || 'general'}::${errKey}`;
            if (!clusters.has(key)) {
                clusters.set(key, {
                    clusterKey: key,
                    runType: sp.runType,
                    component: sp.skill || sp.tool || sp.agentId,
                    rootCauseSignature: errKey,
                    occurrences: 0,
                    sampleTraceIds: [],
                    recommendedAction: errKey.includes('unverified')
                        ? 'Strengthen tool verification & evidence rubric in Harness/Skill'
                        : 'Trigger SkillCreator gap review or RecursiveHarnessOptimizer round'
                });
            }
            const c = clusters.get(key);
            c.occurrences++;
            if (c.sampleTraceIds.length < 5) c.sampleTraceIds.push(sp.traceId);
        }
        return {
            totalSpansAnalyzed: spans.length,
            failedSpansCount: failed.length,
            clusters: Array.from(clusters.values()).sort((a, b) => b.occurrences - a.occurrences)
        };
    }
}

module.exports = {
    AgentObservabilityPlatform,
    EVALUATOR_VERSION
};
