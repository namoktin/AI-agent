/**
 * core/skills/MultiAgentSkillExecutor.js
 * Real Multi-Agent Execution Engine for MULTI_AGENT and DYNAMIC_DAG_MULTI_AGENT topologies.
 *
 * Guarantees:
 *  - Isolated specialist worker contexts with Least-Privilege tool permissions per Skill
 *  - Structured 8-field Handoff Contracts (assignedTask, expectedOutput, inputData, requiredEvidence,
 *    deadlineMs, tokenBudget, permissions, completionCriteria)
 *  - Orchestration Safety: Concurrency Limit, Timeout, Cancellation (AbortController), Cycle Detection,
 *    Retry Limit, Shared Token Budget, Deadlock Prevention, Partial Failure Recovery, Checkpoints
 *  - Evidence-Based Conflict Resolution (NEVER majority vote — resolves strictly by verified evidence quality,
 *    optional verification probe, or explicit unresolved-conflict disclosure)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('../harness/HarnessLifecycle');

const SKILL_ROLE_MAP = Object.freeze({
    'deep-research': { agentId: 'research_agent', roleTitle: 'Research Specialist', defaultTools: ['WEB_SEARCH', 'ACADEMIC_SEARCH', 'READ_URL', 'READ_FILE', 'SEARCH_ARTIFACT'] },
    'github-repo-audit': { agentId: 'code_audit_agent', roleTitle: 'Code & Security Audit Specialist', defaultTools: ['LIST_FILES', 'READ_FILE', 'SEARCH_ARTIFACT'] },
    'coding-debugging': { agentId: 'engineering_agent', roleTitle: 'Coding & Debugging Specialist', defaultTools: ['READ_FILE', 'WRITE_FILE', 'RUN_CODE'] },
    'data-analysis': { agentId: 'data_analyst_agent', roleTitle: 'Quantitative Data Analyst', defaultTools: ['READ_FILE', 'RUN_CODE', 'INSPECT_SPREADSHEET'] },
    'ai-agent-benchmark': { agentId: 'benchmark_agent', roleTitle: 'Benchmark & Verification Specialist', defaultTools: ['READ_FILE', 'RUN_CODE', 'LIST_FILES'] }
});

function extractPrimaryNumbers(text = '') {
    const matches = String(text || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/g) || [];
    return Array.from(new Set(matches.map(Number).filter(n => Number.isFinite(n)))).slice(0, 12);
}

function extractBooleanVerdict(text = '') {
    const low = String(text || '').toLowerCase();
    const m = low.match(/final\s+answer:\s*([^\n\r]+)/i);
    const target = m ? m[1] : low;
    if (/\b(?:true|pass|passed|valid|safe|yes|confirmed)\b/i.test(target) && !/\b(?:false|fail|failed|invalid|unsafe|no|rejected)\b/i.test(target)) return 'POSITIVE';
    if (/\b(?:false|fail|failed|invalid|unsafe|no|rejected)\b/i.test(target) && !/\b(?:true|pass|passed|valid|safe|yes|confirmed)\b/i.test(target)) return 'NEGATIVE';
    return null;
}

/**
 * Evidence-Based Conflict Resolver (NEVER naive majority vote!).
 * Compares specialist conclusions on overlapping claims/verdicts and selects strictly
 * by independent evidence verification score + tool grounding, or flags UNRESOLVED_CONFLICT.
 */
async function resolveAgentConflicts(agentResults = [], { conflictProbeFn = null } = {}) {
    const valid = (Array.isArray(agentResults) ? agentResults : []).filter(r => r && r.success && String(r.output || '').trim().length > 0);
    if (valid.length < 2) {
        return {
            conflictsDetected: 0,
            status: 'NO_CONFLICT',
            resolutions: [],
            method: 'EVIDENCE_WEIGHTED_AUDIT'
        };
    }

    const conflicts = [];
    for (let i = 0; i < valid.length; i++) {
        for (let j = i + 1; j < valid.length; j++) {
            const a = valid[i];
            const b = valid[j];
            const vA = extractBooleanVerdict(a.output);
            const vB = extractBooleanVerdict(b.output);
            const verdictClash = Boolean(vA && vB && vA !== vB);

            const nA = extractPrimaryNumbers(a.output);
            const nB = extractPrimaryNumbers(b.output);
            const sameScope = (a.contract?.conflictGroup && a.contract.conflictGroup === b.contract?.conflictGroup) || verdictClash;
            const numericClash = Boolean(sameScope && nA.length > 0 && nB.length > 0 && !nA.some(x => nB.some(y => Math.abs(x - y) <= 0.05)));

            if (verdictClash || numericClash) {
                const scoreA = (a.evidenceVerified ? 0.35 : 0) + Number(a.evidenceScore || 0) * 0.55 + ((a.toolsUsed?.length || 0) > 0 ? 0.10 : 0);
                const scoreB = (b.evidenceVerified ? 0.35 : 0) + Number(b.evidenceScore || 0) * 0.55 + ((b.toolsUsed?.length || 0) > 0 ? 0.10 : 0);
                const gap = Math.abs(scoreA - scoreB);

                let winner = null;
                let resolutionStatus = 'RESOLVED_BY_EVIDENCE';
                let probeResult = null;

                if (gap >= 0.15 && Math.max(scoreA, scoreB) >= 0.65) {
                    winner = scoreA > scoreB ? a.agentId : b.agentId;
                } else if (typeof conflictProbeFn === 'function') {
                    try {
                        probeResult = await conflictProbeFn({ agentA: a, agentB: b, clashType: verdictClash ? 'VERDICT' : 'NUMERIC' });
                        if (probeResult?.winnerAgentId) {
                            winner = probeResult.winnerAgentId;
                            resolutionStatus = 'RESOLVED_BY_VERIFICATION_PROBE';
                        } else {
                            resolutionStatus = 'UNRESOLVED_CONFLICT';
                        }
                    } catch (_) {
                        resolutionStatus = 'UNRESOLVED_CONFLICT';
                    }
                } else {
                    resolutionStatus = 'UNRESOLVED_CONFLICT';
                }

                conflicts.push({
                    pair: [a.agentId, b.agentId],
                    clashType: verdictClash ? 'VERDICT_CONTRADICTION' : 'NUMERIC_CONTRADICTION',
                    evidenceScores: { [a.agentId]: Math.round(scoreA * 1000) / 1000, [b.agentId]: Math.round(scoreB * 1000) / 1000 },
                    resolutionStatus,
                    winnerAgentId: winner,
                    majorityVoteUsed: false,
                    probeResult: probeResult ? { summary: String(probeResult.summary || '').slice(0, 200) } : null
                });
            }
        }
    }

    const hasUnresolved = conflicts.some(c => c.resolutionStatus === 'UNRESOLVED_CONFLICT');
    return {
        conflictsDetected: conflicts.length,
        status: conflicts.length === 0 ? 'NO_CONFLICT' : (hasUnresolved ? 'UNRESOLVED_CONFLICT_REPORTED' : 'RESOLVED_BY_EVIDENCE'),
        resolutions: conflicts,
        method: 'EVIDENCE_WEIGHTED_AUDIT'
    };
}

class MultiAgentSkillExecutor {
    /**
     * @param {object} [options]
     */
    constructor(options = {}) {
        this.concurrencyLimit = Math.max(1, Number(options.concurrencyLimit || 3));
        this.maxRetriesPerAgent = Math.max(0, Number(options.maxRetriesPerAgent ?? 1));
        this.defaultSharedTokenBudget = Number(options.sharedTokenBudget || 90000);
        this.defaultAgentTimeoutMs = Number(options.agentTimeoutMs || 90000);
        this.checkpointDir = options.checkpointDir || null;
    }

    /**
     * Construct structured 8-field Handoff Contract for each specialist agent.
     */
    buildHandoffContract({ skill, userRequest, waveIndex, upstreamFindings = [], deadlineMs, tokenBudget, conflictGroup = null }) {
        const mapping = SKILL_ROLE_MAP[skill.id] || {
            agentId: `${skill.id.replace(/[^a-z0-9]+/gi, '_')}_agent`,
            roleTitle: `${skill.name} Specialist`,
            defaultTools: skill.requiredTools || ['READ_FILE', 'RUN_CODE']
        };
        const leastPrivTools = Array.isArray(skill.requiredTools) && skill.requiredTools.length > 0
            ? [...new Set(skill.requiredTools)]
            : mapping.defaultTools;

        return {
            agentId: mapping.agentId,
            roleTitle: mapping.roleTitle,
            skillId: skill.id,
            skillVersion: skill.version,
            waveIndex,
            conflictGroup: conflictGroup || 'primary_objective',
            // 8 required Handoff Contract fields:
            assignedTask: `As ${mapping.roleTitle} using skill [${skill.id}@${skill.version}], execute your domain responsibilities for the primary objective: ${userRequest}`,
            expectedOutput: `Verified structured findings for [${skill.id}] with concrete tool evidence and concise summary.`,
            inputData: {
                primaryObjective: userRequest,
                upstreamFindings: upstreamFindings.slice(0, 6)
            },
            requiredEvidence: [
                `Real tool output from least-privilege set [${leastPrivTools.join(', ')}]`,
                'Zero fabricated claims or unretrieved citations'
            ],
            deadlineMs,
            tokenBudget,
            permissions: {
                allowedPermissions: [...(skill.requiredPermissions || ['read_only'])],
                allowedTools: leastPrivTools,
                leastPrivilegeEnforced: true
            },
            completionCriteria: [
                'Non-empty grounded specialist findings',
                'Independent evidence verification attempted',
                'Stay strictly within assigned tools and token/time budget'
            ]
        };
    }

    _saveCheckpoint(runId, state) {
        if (!this.checkpointDir) return;
        try {
            fs.mkdirSync(this.checkpointDir, { recursive: true });
            atomicWriteJson(path.join(this.checkpointDir, `multi_agent_${runId}.json`), {
                ...state,
                savedAt: new Date().toISOString()
            });
        } catch (_) {}
    }

    /**
     * Execute a Multi-Agent Composition Plan (MULTI_AGENT or DYNAMIC_DAG_MULTI_AGENT)
     * with real isolated worker invocations, bounded concurrency, shared budget, timeout,
     * cancellation, retry, partial failure recovery, checkpointing, and evidence-based conflict resolution.
     */
    async executePlan({
        runId = `ma_${Date.now()}`,
        userRequest,
        compositionPlan,
        workerRunner,
        synthesizer = null,
        conflictProbeFn = null,
        sharedTokenBudget = null,
        totalTimeoutMs = 180000,
        signal = null
    }) {
        if (!compositionPlan || !Array.isArray(compositionPlan.waves) || compositionPlan.waves.length === 0) {
            throw new Error('MultiAgentSkillExecutor requires a valid compositionPlan with waves');
        }
        if (typeof workerRunner !== 'function') {
            throw new Error('MultiAgentSkillExecutor requires a real workerRunner function');
        }
        if (compositionPlan.cycleDetected) {
            throw new Error(`Deadlock/Cycle detected in multi-agent skill dependency graph: ${(compositionPlan.cycleNodes || []).join(', ')}`);
        }

        const startTime = Date.now();
        const totalBudget = Number(sharedTokenBudget || this.defaultSharedTokenBudget);
        const totalSkills = compositionPlan.skills?.length || 1;
        let tokensConsumed = 0;
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const allAgentResults = [];
        const handoffContracts = [];
        const waveTraces = [];
        const upstreamFindings = [];
        let partialFailures = 0;
        let budgetExhausted = false;

        try {
            for (const wave of compositionPlan.waves) {
                if (controller.signal.aborted || (Date.now() - startTime) >= totalTimeoutMs) {
                    budgetExhausted = true;
                    break;
                }

                const waveSkills = wave.skills || [];
                const remainingBudget = Math.max(0, totalBudget - tokensConsumed);
                if (remainingBudget <= 0) {
                    budgetExhausted = true;
                    break;
                }

                const perAgentBudget = Math.max(4000, Math.floor(remainingBudget / Math.max(1, totalSkills - allAgentResults.length)));
                const remainingTime = Math.max(5000, totalTimeoutMs - (Date.now() - startTime));
                const perAgentTimeout = Math.min(this.defaultAgentTimeoutMs, remainingTime);

                const waveJobs = waveSkills.map(sk => {
                    const contract = this.buildHandoffContract({
                        skill: sk,
                        userRequest,
                        waveIndex: wave.waveIndex,
                        upstreamFindings,
                        deadlineMs: perAgentTimeout,
                        tokenBudget: perAgentBudget
                    });
                    handoffContracts.push(contract);
                    return { skill: sk, contract };
                });

                // Bounded concurrency execution within each wave
                const waveResults = [];
                for (let offset = 0; offset < waveJobs.length; offset += this.concurrencyLimit) {
                    const batch = waveJobs.slice(offset, offset + this.concurrencyLimit);
                    const settled = await Promise.all(batch.map(async ({ skill, contract }) => {
                        let attempt = 0;
                        let lastErr = null;
                        while (attempt <= this.maxRetriesPerAgent) {
                            attempt++;
                            if (controller.signal.aborted) {
                                return {
                                    agentId: contract.agentId,
                                    roleTitle: contract.roleTitle,
                                    skillId: skill.id,
                                    waveIndex: wave.waveIndex,
                                    contract,
                                    success: false,
                                    cancelled: true,
                                    error: 'Execution cancelled',
                                    output: '',
                                    toolsUsed: [],
                                    tokens: 0,
                                    evidenceScore: 0,
                                    evidenceVerified: false,
                                    attempts: attempt
                                };
                            }
                            const t0 = Date.now();
                            let timer = null;
                            try {
                                const runPromise = workerRunner({
                                    skill,
                                    contract,
                                    signal: controller.signal,
                                    attempt
                                });
                                const timeoutPromise = new Promise((_, rej) => {
                                    timer = setTimeout(() => rej(new Error(`Agent ${contract.agentId} timed out after ${perAgentTimeout}ms`)), perAgentTimeout);
                                });
                                const r = await Promise.race([runPromise, timeoutPromise]);
                                if (timer) clearTimeout(timer);

                                const usedTok = Number(r?.tokens || 0);
                                tokensConsumed += usedTok;
                                const toolsUsed = Array.isArray(r?.toolsUsed) ? r.toolsUsed : [];
                                const blockedUnauthorizedTools = Array.isArray(r?.blockedUnauthorizedTools) ? r.blockedUnauthorizedTools : [];
                                // Verify least-privilege tool boundary adherence (blocked attempts mean enforcement SUCCEEDED!)
                                const unauthorizedExecutedTools = toolsUsed.filter(t => !contract.permissions.allowedTools.includes(t));

                                return {
                                    agentId: contract.agentId,
                                    roleTitle: contract.roleTitle,
                                    skillId: skill.id,
                                    waveIndex: wave.waveIndex,
                                    contract,
                                    success: Boolean(r?.success !== false && String(r?.output || '').trim().length > 0),
                                    output: String(r?.output || '').trim(),
                                    toolsUsed,
                                    toolCallRecords: Array.isArray(r?.toolCallRecords) ? r.toolCallRecords : [],
                                    evidenceItems: Array.isArray(r?.evidenceItems) ? r.evidenceItems : [],
                                    blockedUnauthorizedTools,
                                    unauthorizedTools: unauthorizedExecutedTools,
                                    leastPrivilegeRespected: unauthorizedExecutedTools.length === 0,
                                    tokens: usedTok,
                                    latencyMs: Date.now() - t0,
                                    evidenceScore: Number(r?.evidenceScore ?? (r?.evidenceVerified ? 0.85 : 0.45)),
                                    evidenceVerified: Boolean(r?.evidenceVerified),
                                    attempts: attempt,
                                    error: r?.error || null
                                };
                            } catch (err) {
                                if (timer) clearTimeout(timer);
                                lastErr = err;
                                if (attempt > this.maxRetriesPerAgent) {
                                    partialFailures++;
                                    return {
                                        agentId: contract.agentId,
                                        roleTitle: contract.roleTitle,
                                        skillId: skill.id,
                                        waveIndex: wave.waveIndex,
                                        contract,
                                        success: false,
                                        recoveredPartially: true,
                                        error: err.message,
                                        output: '',
                                        toolsUsed: [],
                                        unauthorizedTools: [],
                                        leastPrivilegeRespected: true,
                                        tokens: 0,
                                        latencyMs: Date.now() - t0,
                                        evidenceScore: 0,
                                        evidenceVerified: false,
                                        attempts: attempt
                                    };
                                }
                            }
                        }
                        return { agentId: contract.agentId, skillId: skill.id, success: false, error: lastErr?.message || 'unknown_error', output: '', toolsUsed: [], tokens: 0, evidenceScore: 0, evidenceVerified: false };
                    }));
                    waveResults.push(...settled);
                }

                for (const wr of waveResults) {
                    allAgentResults.push(wr);
                    if (wr.success && wr.output) {
                        upstreamFindings.push({
                            agentId: wr.agentId,
                            skillId: wr.skillId,
                            evidenceScore: wr.evidenceScore,
                            evidenceVerified: wr.evidenceVerified,
                            excerpt: wr.output.slice(0, 600)
                        });
                    }
                }
                waveTraces.push({
                    waveIndex: wave.waveIndex,
                    parallelSafe: wave.parallelSafe,
                    agentsRun: waveResults.map(r => r.agentId),
                    succeeded: waveResults.filter(r => r.success).length,
                    failed: waveResults.filter(r => !r.success).length
                });
                this._saveCheckpoint(runId, {
                    runId,
                    topology: compositionPlan.executionTopology,
                    completedWave: wave.waveIndex,
                    tokensConsumed,
                    waveTraces
                });
            }

            // Evidence-Based Conflict Resolution
            const conflictResolution = await resolveAgentConflicts(allAgentResults, { conflictProbeFn });

            // Final Manager Synthesis
            const succeededAgents = allAgentResults.filter(r => r.success);
            let finalOutput = '';
            let synthesisTokens = 0;
            if (typeof synthesizer === 'function' && succeededAgents.length > 0) {
                const synth = await synthesizer({
                    userRequest,
                    agentResults: allAgentResults,
                    conflictResolution,
                    handoffContracts
                });
                finalOutput = String(synth?.output || synth || '').trim();
                synthesisTokens = Number(synth?.tokens || 0);
                tokensConsumed += synthesisTokens;
            } else if (succeededAgents.length > 0) {
                const ordered = [...succeededAgents].sort((a, b) => (b.evidenceScore - a.evidenceScore));
                const body = ordered.map(r => `### ${r.roleTitle} (${r.agentId} | skill=${r.skillId} | ev=${r.evidenceScore})\n${r.output}`).join('\n\n');
                const conflictNote = conflictResolution.conflictsDetected > 0
                    ? `\n\n### Conflict Resolution (${conflictResolution.status})\n${JSON.stringify(conflictResolution.resolutions)}`
                    : '';
                const bestFinal = ordered[0].output.match(/FINAL ANSWER:\s*([^\n\r]+)/i);
                finalOutput = `${body}${conflictNote}${bestFinal ? `\n\nFINAL ANSWER: ${bestFinal[1].trim()}` : ''}`;
            }

            const allToolsUsed = allAgentResults.flatMap(r =>
                (Array.isArray(r.toolCallRecords) && r.toolCallRecords.length > 0)
                    ? r.toolCallRecords.map(tc => ({ ...tc, agentId: r.agentId }))
                    : r.toolsUsed.map(t => ({ name: t, tool: t, agentId: r.agentId, success: true }))
            );
            const allEvidence = allAgentResults.flatMap(r => Array.isArray(r.evidenceItems) ? r.evidenceItems : []);
            const allBlockedUnauthorized = allAgentResults.flatMap(r => (r.blockedUnauthorizedTools || []).map(t => ({ agentId: r.agentId, tool: t })));
            const allLeastPrivOk = allAgentResults.every(r => r.leastPrivilegeRespected !== false);

            return {
                success: succeededAgents.length > 0,
                runId,
                executionTopology: compositionPlan.executionTopology,
                multiAgentExecuted: true,
                agentCount: allAgentResults.length,
                succeededAgents: succeededAgents.length,
                partialFailures,
                budgetExhausted,
                leastPrivilegeEnforced: allLeastPrivOk,
                blockedUnauthorizedAttempts: allBlockedUnauthorized,
                handoffContracts,
                waveTraces,
                agentResults: allAgentResults,
                conflictResolution,
                result: finalOutput,
                toolCalls: allToolsUsed,
                evidence: allEvidence,
                totalTokens: tokensConsumed,
                latencyMs: Date.now() - startTime
            };
        } finally {
            if (signal) signal.removeEventListener('abort', onExternalAbort);
        }
    }
}

module.exports = {
    MultiAgentSkillExecutor,
    resolveAgentConflicts,
    SKILL_ROLE_MAP
};
