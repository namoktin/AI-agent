/**
 * core/skills/MultiAgentSkillExecutor.js
 * Real Multi-Agent Execution Engine for MULTI_AGENT and DYNAMIC_DAG_MULTI_AGENT topologies.
 *
 * Guarantees:
 *  - Isolated specialist worker contexts with Least-Privilege tool permissions per Skill
 *  - Structured 8-field Handoff Contracts (validated before dispatch)
 *  - Fail-Closed Evidence Propagation (ZERO arbitrary 0.85/0.45 default evidence scores!)
 *  - Orchestration Safety: Concurrency Limit, Timeout, Cancellation (AbortController), Cycle Detection,
 *    Retry Limit, Shared Token Budget, Deadlock Prevention, Partial Failure Recovery, Checkpoints
 *  - 7-Scenario Evidence-Based Conflict Resolution (NEVER majority vote; preserves UNRESOLVED_CONFLICT
 *    when evidence is insufficient; never suppresses tool-evidenced security findings)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('../harness/HarnessLifecycle');

const CONFLICT_TYPES = Object.freeze({
    NUMERIC_CONTRADICTION: 'NUMERIC_CONTRADICTION',
    ROOT_CAUSE_CONTRADICTION: 'ROOT_CAUSE_CONTRADICTION',
    EVIDENCE_ASYMMETRY_CONFLICT: 'EVIDENCE_ASYMMETRY_CONFLICT',
    SOURCE_CONTRADICTION: 'SOURCE_CONTRADICTION',
    OUTCOME_STATUS_CONFLICT: 'OUTCOME_STATUS_CONFLICT',
    CODE_DIFF_CONFLICT: 'CODE_DIFF_CONFLICT',
    SECURITY_ASYMMETRY_CONFLICT: 'SECURITY_ASYMMETRY_CONFLICT',
    VERDICT_CONTRADICTION: 'VERDICT_CONTRADICTION'
});

const SKILL_ROLE_MAP = Object.freeze({
    'deep-research': { agentId: 'research_agent', roleTitle: 'Research Specialist', defaultTools: ['WEB_SEARCH', 'ACADEMIC_SEARCH', 'READ_URL', 'READ_FILE', 'SEARCH_ARTIFACT'] },
    'github-repo-audit': { agentId: 'code_audit_agent', roleTitle: 'Code & Security Audit Specialist', defaultTools: ['LIST_FILES', 'READ_FILE', 'SEARCH_ARTIFACT'] },
    'coding-debugging': { agentId: 'engineering_agent', roleTitle: 'Coding & Debugging Specialist', defaultTools: ['READ_FILE', 'WRITE_FILE', 'RUN_CODE'] },
    'data-analysis': { agentId: 'data_analyst_agent', roleTitle: 'Quantitative Data Analyst', defaultTools: ['READ_FILE', 'RUN_CODE', 'INSPECT_SPREADSHEET'] },
    'ai-agent-benchmark': { agentId: 'benchmark_agent', roleTitle: 'Benchmark & Verification Specialist', defaultTools: ['READ_FILE', 'RUN_CODE', 'LIST_FILES'] }
});

const SECURITY_FINDING_RE = /\b(?:command\s+injection|sql\s+injection|xss|ssrf|hardcoded\s+(?:secret|token|key|password)|path\s+traversal|rce|vulnerability|cve-\d{4}-\d+|execSync\s*\(|eval\s*\()\b/i;
const SECURITY_CLEAR_RE = /\b(?:no\s+(?:security\s+)?(?:vulnerabilit|flaw|issue)s?\s+found|code\s+is\s+safe|zero\s+vulnerabilities|security:\s*clean)\b/i;
const ROOT_CAUSE_RE = /(?:root\s*cause|caused\s+by|bug\s+is)[:\s-]+([^\n.;]{6,100})/i;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const CODE_BLOCK_RE = /```[\w]*\n([\s\S]*?)```/;

function extractPrimaryNumbers(text = '') {
    const m = String(text || '').match(/final\s+answer:\s*([^\n\r]+)/i);
    const scope = m ? m[1] : String(text || '');
    const matches = scope.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/g) || [];
    return Array.from(new Set(matches.map(Number).filter(n => Number.isFinite(n)))).slice(0, 12);
}

function extractBooleanVerdict(text = '') {
    const low = String(text || '').toLowerCase();
    const m = low.match(/final\s+answer:\s*([^\n\r]+)/i);
    const target = m ? m[1] : low;
    const pos = /\b(?:true|pass|passed|valid|safe|yes|confirmed)\b/i.test(target);
    const neg = /\b(?:false|fail|failed|invalid|unsafe|no|rejected)\b/i.test(target);
    if (pos && !neg) return 'POSITIVE';
    if (neg && !pos) return 'NEGATIVE';
    return null;
}

function extractSources(agent = {}) {
    const sources = [];
    for (const ev of (Array.isArray(agent.evidenceItems) ? agent.evidenceItems : [])) {
        sources.push(typeof ev === 'string' ? ev : (ev?.url || ev?.source || JSON.stringify(ev).slice(0, 120)));
    }
    for (const t of (Array.isArray(agent.toolsUsed) ? agent.toolsUsed : [])) {
        sources.push(`tool:${t}`);
    }
    const urls = String(agent.output || '').match(URL_RE) || [];
    for (const u of urls) sources.push(u);
    return Array.from(new Set(sources)).slice(0, 10);
}

/**
 * Compute strict fail-closed evidence reliability [0..1] (NEVER relies on majority vote!).
 */
function computeEvidenceReliability(agent = {}) {
    const hasScore = typeof agent.evidenceScore === 'number' && Number.isFinite(agent.evidenceScore);
    const toolsCount = Array.isArray(agent.toolsUsed) ? agent.toolsUsed.length : 0;
    const evItemsCount = Array.isArray(agent.evidenceItems) ? agent.evidenceItems.length : 0;
    const hasRealBacking = toolsCount > 0 || evItemsCount > 0;
    if (!hasRealBacking && !hasScore) return 0;
    const verifiedBonus = (agent.evidenceVerified === true && hasRealBacking) ? 0.35 : 0;
    const scorePart = hasScore ? Math.max(0, Math.min(1, agent.evidenceScore)) * 0.50 : 0;
    const backingPart = hasRealBacking ? Math.min(0.15, (toolsCount + evItemsCount) * 0.05) : 0;
    return Math.round((verifiedBonus + scorePart + backingPart) * 1000) / 1000;
}

function validateHandoffContract(contract) {
    const requiredFields = ['assignedTask', 'expectedOutput', 'inputData', 'requiredEvidence', 'deadlineMs', 'tokenBudget', 'permissions', 'completionCriteria'];
    const missing = requiredFields.filter(f => !contract || contract[f] === undefined || contract[f] === null);
    if (contract?.permissions && !Array.isArray(contract.permissions.allowedTools)) {
        missing.push('permissions.allowedTools');
    }
    return { valid: missing.length === 0, missing };
}

/**
 * 8-Step Evidence-Based Conflict Resolver across all 7 Conflict Scenarios.
 * NEVER uses majority voting; preserves UNRESOLVED_CONFLICT whenever evidence is insufficient.
 */
async function resolveAgentConflicts(agentResults = [], { conflictProbeFn = null, specialistTieBreakerFn = null } = {}) {
    const list = Array.isArray(agentResults) ? agentResults.filter(Boolean) : [];
    if (list.length < 2) {
        return {
            conflictsDetected: 0,
            status: 'NO_CONFLICT',
            resolutions: [],
            unresolvedConflicts: [],
            majorityVoteUsed: false,
            method: 'EVIDENCE_WEIGHTED_AUDIT'
        };
    }

    const resolutions = [];
    for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
            const a = list[i];
            const b = list[j];
            const outA = String(a.output || '').trim();
            const outB = String(b.output || '').trim();

            // Step 1 & 2: Detect disagreement across all 7 conflict types
            const detectedTypes = [];
            let claimA = outA.slice(0, 160);
            let claimB = outB.slice(0, 160);

            // Scenario 5: One reports success while another detects an execution failure
            if (Boolean(a.success) !== Boolean(b.success) && (a.reportedFailure || b.reportedFailure || a.error || b.error)) {
                detectedTypes.push(CONFLICT_TYPES.OUTCOME_STATUS_CONFLICT);
                claimA = a.success ? `SUCCESS: ${outA.slice(0, 120)}` : `FAILURE: ${a.error || outA.slice(0, 120)}`;
                claimB = b.success ? `SUCCESS: ${outB.slice(0, 120)}` : `FAILURE: ${b.error || outB.slice(0, 120)}`;
            }

            if (outA && outB) {
                // Scenario 7: Security vulnerability found by one agent, overlooked by another
                const secFoundA = SECURITY_FINDING_RE.test(outA);
                const secFoundB = SECURITY_FINDING_RE.test(outB);
                const secClearA = SECURITY_CLEAR_RE.test(outA);
                const secClearB = SECURITY_CLEAR_RE.test(outB);
                if ((secFoundA && secClearB) || (secFoundB && secClearA)) {
                    detectedTypes.push(CONFLICT_TYPES.SECURITY_ASYMMETRY_CONFLICT);
                }

                // Scenario 1: Conflicting numerical results
                const vA = extractBooleanVerdict(outA);
                const vB = extractBooleanVerdict(outB);
                const verdictClash = Boolean(vA && vB && vA !== vB);
                if (verdictClash) detectedTypes.push(CONFLICT_TYPES.VERDICT_CONTRADICTION);

                const nA = extractPrimaryNumbers(outA);
                const nB = extractPrimaryNumbers(outB);
                const sameScope = !a.contract?.conflictGroup || !b.contract?.conflictGroup || a.contract.conflictGroup === b.contract.conflictGroup;
                if (sameScope && nA.length > 0 && nB.length > 0 && !nA.some(x => nB.some(y => Math.abs(x - y) <= 0.05))) {
                    detectedTypes.push(CONFLICT_TYPES.NUMERIC_CONTRADICTION);
                }

                // Scenario 2: Conflicting root causes
                const rcA = outA.match(ROOT_CAUSE_RE)?.[1]?.trim().toLowerCase();
                const rcB = outB.match(ROOT_CAUSE_RE)?.[1]?.trim().toLowerCase();
                if (rcA && rcB) {
                    const tokA = new Set(rcA.split(/[^a-z0-9]+/).filter(w => w.length >= 4));
                    const tokB = new Set(rcB.split(/[^a-z0-9]+/).filter(w => w.length >= 4));
                    const overlap = [...tokA].filter(w => tokB.has(w)).length;
                    if (tokA.size > 0 && tokB.size > 0 && overlap === 0) {
                        detectedTypes.push(CONFLICT_TYPES.ROOT_CAUSE_CONTRADICTION);
                        claimA = `root_cause=${rcA}`;
                        claimB = `root_cause=${rcB}`;
                    }
                }

                // Scenario 6: Conflicting code modifications
                const codeA = outA.match(CODE_BLOCK_RE)?.[1]?.trim();
                const codeB = outB.match(CODE_BLOCK_RE)?.[1]?.trim();
                if (codeA && codeB && codeA.replace(/\s+/g, '') !== codeB.replace(/\s+/g, '')) {
                    const fnA = codeA.match(/(?:def|function)\s+([a-zA-Z0-9_]+)/)?.[1];
                    const fnB = codeB.match(/(?:def|function)\s+([a-zA-Z0-9_]+)/)?.[1];
                    if ((fnA && fnB && fnA === fnB) || (a.targetFile && a.targetFile === b.targetFile)) {
                        detectedTypes.push(CONFLICT_TYPES.CODE_DIFF_CONFLICT);
                    }
                }

                // Scenario 4: Contradictory sources
                const srcUrlsA = outA.match(URL_RE) || [];
                const srcUrlsB = outB.match(URL_RE) || [];
                if (srcUrlsA.length > 0 && srcUrlsB.length > 0 && !srcUrlsA.some(u => srcUrlsB.includes(u)) && (verdictClash || detectedTypes.includes(CONFLICT_TYPES.NUMERIC_CONTRADICTION))) {
                    detectedTypes.push(CONFLICT_TYPES.SOURCE_CONTRADICTION);
                }
            }

            if (detectedTypes.length === 0) continue;

            // Step 3, 4 & 5: Trace sources, inspect evidence & evaluate evidence reliability
            const sourcesA = extractSources(a);
            const sourcesB = extractSources(b);
            const relA = computeEvidenceReliability(a);
            const relB = computeEvidenceReliability(b);

            if ((relA >= 0.65 && relB < 0.25) || (relB >= 0.65 && relA < 0.25)) {
                if (!detectedTypes.includes(CONFLICT_TYPES.EVIDENCE_ASYMMETRY_CONFLICT)) {
                    detectedTypes.push(CONFLICT_TYPES.EVIDENCE_ASYMMETRY_CONFLICT);
                }
            }

            const gap = Math.abs(relA - relB);
            let winner = null;
            let resolutionStatus = 'UNRESOLVED_CONFLICT';
            let probeResult = null;
            let tieBreakerResult = null;

            // Security precedence rule: NEVER suppress a tool-evidenced security vulnerability!
            if (detectedTypes.includes(CONFLICT_TYPES.SECURITY_ASYMMETRY_CONFLICT)) {
                const secFinder = SECURITY_FINDING_RE.test(outA) ? a : b;
                const finderRel = secFinder === a ? relA : relB;
                if (finderRel >= 0.50 || (secFinder.toolsUsed?.length || 0) > 0) {
                    winner = secFinder.agentId;
                    resolutionStatus = 'RESOLVED_SECURITY_PRECEDENCE';
                }
            }

            // Evidence-reliability precedence rule (requires real backing & clear gap >= 0.15)
            if (!winner && gap >= 0.15 && Math.max(relA, relB) >= 0.60) {
                winner = relA > relB ? a.agentId : b.agentId;
                resolutionStatus = 'RESOLVED_BY_EVIDENCE';
            }

            // Step 6: Run additional verification probe when evidence is inconclusive
            if (!winner && typeof conflictProbeFn === 'function') {
                try {
                    probeResult = await conflictProbeFn({
                        agentA: a,
                        agentB: b,
                        conflictTypes: detectedTypes,
                        sourcesA,
                        sourcesB
                    });
                    if (probeResult?.winnerAgentId && probeResult?.evidenceVerified !== false) {
                        winner = probeResult.winnerAgentId;
                        resolutionStatus = 'RESOLVED_BY_VERIFICATION_PROBE';
                    }
                } catch (_) {}
            }

            // Step 7: Optional independent specialist tie-breaker when probe didn't resolve
            if (!winner && typeof specialistTieBreakerFn === 'function') {
                try {
                    tieBreakerResult = await specialistTieBreakerFn({
                        agentA: a,
                        agentB: b,
                        conflictTypes: detectedTypes,
                        sourcesA,
                        sourcesB
                    });
                    if (tieBreakerResult?.winnerAgentId && tieBreakerResult?.evidenceVerified === true) {
                        winner = tieBreakerResult.winnerAgentId;
                        resolutionStatus = 'RESOLVED_BY_SPECIALIST';
                    }
                } catch (_) {}
            }

            // Step 8: Preserve UNRESOLVED_CONFLICT transparently if evidence still insufficient (no false consensus!)
            resolutions.push({
                pair: [a.agentId, b.agentId],
                conflictTypes: detectedTypes,
                clashType: detectedTypes[0],
                claims: { [a.agentId]: claimA, [b.agentId]: claimB },
                sources: { [a.agentId]: sourcesA, [b.agentId]: sourcesB },
                evidenceScores: { [a.agentId]: relA, [b.agentId]: relB },
                resolutionStatus,
                winnerAgentId: winner,
                majorityVoteUsed: false,
                probeResult: probeResult ? { summary: String(probeResult.summary || '').slice(0, 220), winnerAgentId: probeResult.winnerAgentId || null } : null,
                tieBreakerResult: tieBreakerResult ? { summary: String(tieBreakerResult.summary || '').slice(0, 220), winnerAgentId: tieBreakerResult.winnerAgentId || null } : null
            });
        }
    }

    const unresolvedConflicts = resolutions.filter(r => r.resolutionStatus === 'UNRESOLVED_CONFLICT');
    return {
        conflictsDetected: resolutions.length,
        status: resolutions.length === 0
            ? 'NO_CONFLICT'
            : (unresolvedConflicts.length > 0 ? 'UNRESOLVED_CONFLICT_REPORTED' : 'RESOLVED_BY_EVIDENCE'),
        resolutions,
        unresolvedConflicts,
        majorityVoteUsed: false,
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

    loadCheckpoint(runId) {
        if (!this.checkpointDir) return null;
        const fp = path.join(this.checkpointDir, `multi_agent_${runId}.json`);
        if (!fs.existsSync(fp)) return null;
        try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (_) { return null; }
    }

    /**
     * Execute a Multi-Agent Composition Plan (MULTI_AGENT or DYNAMIC_DAG_MULTI_AGENT)
     * with real isolated worker invocations, strict Handoff Contract validation, fail-closed evidence,
     * bounded concurrency, shared budget, timeout, cancellation, retry, checkpointing, and 7-scenario conflict resolution.
     */
    async executePlan({
        runId = `ma_${Date.now()}`,
        userRequest,
        compositionPlan,
        workerRunner,
        synthesizer = null,
        conflictProbeFn = null,
        specialistTieBreakerFn = null,
        sharedTokenBudget = null,
        totalTimeoutMs = 180000,
        signal = null,
        resumeFromCheckpoint = false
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
        const priorCheckpoint = resumeFromCheckpoint ? this.loadCheckpoint(runId) : null;
        let tokensConsumed = Number(priorCheckpoint?.tokensConsumed || 0);

        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const allAgentResults = Array.isArray(priorCheckpoint?.agentResults) ? [...priorCheckpoint.agentResults] : [];
        const handoffContracts = [];
        const waveTraces = Array.isArray(priorCheckpoint?.waveTraces) ? [...priorCheckpoint.waveTraces] : [];
        const upstreamFindings = Array.isArray(priorCheckpoint?.upstreamFindings) ? [...priorCheckpoint.upstreamFindings] : [];
        const completedWaveIdx = Number(priorCheckpoint?.completedWave || 0);
        let partialFailures = Number(priorCheckpoint?.partialFailures || 0);
        let budgetExhausted = false;

        try {
            for (const wave of compositionPlan.waves) {
                if (wave.waveIndex <= completedWaveIdx) continue;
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
                const remainingTime = Math.max(1000, totalTimeoutMs - (Date.now() - startTime));
                const perAgentTimeout = Math.min(this.defaultAgentTimeoutMs, remainingTime);

                const waveJobs = waveSkills.map(sk => {
                    const contract = sk.customContract || this.buildHandoffContract({
                        skill: sk,
                        userRequest,
                        waveIndex: wave.waveIndex,
                        upstreamFindings,
                        deadlineMs: perAgentTimeout,
                        tokenBudget: perAgentBudget
                    });
                    const check = validateHandoffContract(contract);
                    if (!check.valid) {
                        throw new Error(`Invalid Handoff Contract for skill [${sk.id}]: missing [${check.missing.join(', ')}]`);
                    }
                    handoffContracts.push(contract);
                    return { skill: sk, contract };
                });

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
                                    toolCallRecords: [],
                                    evidenceItems: [],
                                    blockedUnauthorizedTools: [],
                                    unauthorizedTools: [],
                                    leastPrivilegeRespected: true,
                                    tokens: 0,
                                    evidenceScore: null,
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
                                const unauthorizedExecutedTools = toolsUsed.filter(t => !contract.permissions.allowedTools.includes(t));

                                // Fail-closed evidence: NEVER fabricate 0.85 or 0.45 when evidenceScore is absent!
                                const evScore = (typeof r?.evidenceScore === 'number' && Number.isFinite(r.evidenceScore))
                                    ? r.evidenceScore
                                    : null;
                                const evItems = Array.isArray(r?.evidenceItems) ? r.evidenceItems : [];
                                const hasRealBacking = toolsUsed.length > 0 || evItems.length > 0;
                                const evVerified = Boolean(r?.evidenceVerified === true && hasRealBacking);

                                return {
                                    agentId: contract.agentId,
                                    roleTitle: contract.roleTitle,
                                    skillId: skill.id,
                                    waveIndex: wave.waveIndex,
                                    contract,
                                    success: Boolean(r?.success !== false && String(r?.output || '').trim().length > 0),
                                    reportedFailure: r?.success === false || Boolean(r?.error),
                                    output: String(r?.output || '').trim(),
                                    toolsUsed,
                                    toolCallRecords: Array.isArray(r?.toolCallRecords) ? r.toolCallRecords : [],
                                    evidenceItems: evItems,
                                    blockedUnauthorizedTools,
                                    unauthorizedTools: unauthorizedExecutedTools,
                                    leastPrivilegeRespected: unauthorizedExecutedTools.length === 0,
                                    tokens: usedTok,
                                    latencyMs: Date.now() - t0,
                                    evidenceScore: evScore,
                                    evidenceVerified: evVerified,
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
                                        reportedFailure: true,
                                        recoveredPartially: true,
                                        error: err.message,
                                        output: '',
                                        toolsUsed: [],
                                        toolCallRecords: [],
                                        evidenceItems: [],
                                        blockedUnauthorizedTools: [],
                                        unauthorizedTools: [],
                                        leastPrivilegeRespected: true,
                                        tokens: 0,
                                        latencyMs: Date.now() - t0,
                                        evidenceScore: null,
                                        evidenceVerified: false,
                                        attempts: attempt
                                    };
                                }
                            }
                        }
                        return { agentId: contract.agentId, skillId: skill.id, success: false, reportedFailure: true, error: lastErr?.message || 'unknown_error', output: '', toolsUsed: [], tokens: 0, evidenceScore: null, evidenceVerified: false };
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
                    partialFailures,
                    waveTraces,
                    upstreamFindings,
                    agentResults: allAgentResults.map(r => ({
                        agentId: r.agentId,
                        roleTitle: r.roleTitle,
                        skillId: r.skillId,
                        waveIndex: r.waveIndex,
                        success: r.success,
                        output: r.output,
                        toolsUsed: r.toolsUsed,
                        evidenceScore: r.evidenceScore,
                        evidenceVerified: r.evidenceVerified
                    }))
                });
            }

            // 8-Step Evidence-Based Conflict Resolution
            const conflictResolution = await resolveAgentConflicts(allAgentResults, {
                conflictProbeFn,
                specialistTieBreakerFn
            });

            // Final Manager Synthesis (preserving unresolved conflicts transparently!)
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
                const ordered = [...succeededAgents].sort((a, b) => (computeEvidenceReliability(b) - computeEvidenceReliability(a)));
                const body = ordered.map(r => `### ${r.roleTitle} (${r.agentId} | skill=${r.skillId} | ev=${r.evidenceScore ?? 'unavailable'})\n${r.output}`).join('\n\n');
                const conflictNote = conflictResolution.conflictsDetected > 0
                    ? `\n\n### Conflict Resolution (${conflictResolution.status})\n${JSON.stringify(conflictResolution.resolutions)}`
                    : '';
                // If unresolved conflict exists, preserve disagreement instead of forcing a single winner!
                const resolvedWinnerId = conflictResolution.resolutions.find(r => r.winnerAgentId)?.winnerAgentId;
                const preferred = (resolvedWinnerId && ordered.find(a => a.agentId === resolvedWinnerId)) || ordered[0];
                const bestFinal = conflictResolution.status === 'UNRESOLVED_CONFLICT_REPORTED'
                    ? null
                    : preferred.output.match(/FINAL ANSWER:\s*([^\n\r]+)/i);
                finalOutput = `${body}${conflictNote}${bestFinal ? `\n\nFINAL ANSWER: ${bestFinal[1].trim()}` : ''}`;
            }

            const allToolsUsed = allAgentResults.flatMap(r =>
                (Array.isArray(r.toolCallRecords) && r.toolCallRecords.length > 0)
                    ? r.toolCallRecords.map(tc => ({ ...tc, agentId: r.agentId }))
                    : (r.toolsUsed || []).map(t => ({ name: t, tool: t, agentId: r.agentId, success: true }))
            );
            const allEvidence = allAgentResults.flatMap(r => Array.isArray(r.evidenceItems) ? r.evidenceItems : []);
            const allBlockedUnauthorized = allAgentResults.flatMap(r => (r.blockedUnauthorizedTools || []).map(t => ({ agentId: r.agentId, tool: t })));
            const allLeastPrivOk = allAgentResults.every(r => r.leastPrivilegeRespected !== false);

            return {
                success: succeededAgents.length > 0,
                runId,
                executionTopology: compositionPlan.executionTopology,
                multiAgentExecuted: true,
                resumedFromCheckpoint: Boolean(priorCheckpoint),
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
    computeEvidenceReliability,
    validateHandoffContract,
    CONFLICT_TYPES,
    SKILL_ROLE_MAP
};
