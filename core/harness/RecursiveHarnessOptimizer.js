/**
 * core/harness/RecursiveHarnessOptimizer.js
 * Multi-Round Recursive Self-Improvement Engine inspired by Google Research Harness² (arXiv:2610.14224),
 * extending Cyber's HarnessOptimizer with:
 *  - Task-Level Recursion: OBSERVE -> GENERATE CANDIDATES -> PROBE -> CONTRAST -> COMPOSE -> EVALUATE -> ADOPT/REJECT
 *  - Harness-Level Recursion: Persistent cross-run improvement lessons with explicit cross-domain applicability gating
 *  - Behavioral Contrast Engine (`computeBehavioralContrast`): compares traces even without ground-truth answers,
 *    explicitly tagged as SUPPORTING_BEHAVIORAL_EVIDENCE (NEVER factual correctness proof!)
 *  - Sequential & Parallel Exploration, Adaptive Recursion Depth, Early Stopping, and Recursive Budget Controls
 *    (maxRecursionDepth, maxCandidates, maxApiCalls, maxTokens, maxCostUsd, maxLatencyMs, verified gain per unit cost)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteJson, readJsonSafe } = require('./HarnessLifecycle');
const { HarnessRegistry } = require('./HarnessRegistry');
const { HarnessProposer } = require('./HarnessProposer');
const { HarnessEvaluator } = require('./HarnessEvaluator');
const { HarnessComposer } = require('./HarnessComposer');

const EXPLORATION_MODES = Object.freeze({
    SEQUENTIAL: 'SEQUENTIAL',
    PARALLEL: 'PARALLEL',
    ADAPTIVE_HYBRID: 'ADAPTIVE_HYBRID'
});

function round4(n) {
    return Math.round((Number(n) || 0) * 10000) / 10000;
}

/**
 * Behavioral Contrast Engine comparing Candidate Trace vs Baseline Trace even when ground-truth is absent.
 * Explicit epistemic rule:
 *  - Fewer steps can be MORE efficient than more steps (never rewards bloated tool spam!).
 *  - Behavioral contrast is strictly SUPPORTING_EVIDENCE, NEVER proof of factual correctness!
 */
function computeBehavioralContrast(baselineTrace = {}, candidateTrace = {}) {
    const baseTools = Array.isArray(baselineTrace.toolsUsed) ? baselineTrace.toolsUsed : [];
    const candTools = Array.isArray(candidateTrace.toolsUsed) ? candidateTrace.toolsUsed : [];
    const baseUnique = new Set(baseTools);
    const candUnique = new Set(candTools);

    const addedTools = [...candUnique].filter(t => !baseUnique.has(t));
    const removedTools = [...baseUnique].filter(t => !candUnique.has(t));
    const baseErrors = Number(baselineTrace.errorCount ?? (Array.isArray(baselineTrace.errors) ? baselineTrace.errors.length : 0));
    const candErrors = Number(candidateTrace.errorCount ?? (Array.isArray(candidateTrace.errors) ? candidateTrace.errors.length : 0));
    const baseRecoveries = Number(baselineTrace.recoveryCount || 0);
    const candRecoveries = Number(candidateTrace.recoveryCount || 0);
    const baseVerify = Number(baselineTrace.verificationAttempts ?? (baselineTrace.evidenceVerified ? 1 : 0));
    const candVerify = Number(candidateTrace.verificationAttempts ?? (candidateTrace.evidenceVerified ? 1 : 0));
    const baseTokens = Number(baselineTrace.tokens || 0);
    const candTokens = Number(candidateTrace.tokens || 0);
    const baseLatency = Number(baselineTrace.latencyMs || 0);
    const candLatency = Number(candidateTrace.latencyMs || 0);

    const sequenceChanged = baseTools.join('->') !== candTools.join('->');
    const errorDelta = candErrors - baseErrors; // negative is better
    const verificationDelta = candVerify - baseVerify; // positive is better
    const stepDelta = candTools.length - baseTools.length;
    const tokenRatio = baseTokens > 0 ? round4(candTokens / baseTokens) : 1.0;

    // Efficiency signal: achieving equal/better verification with fewer/equal steps and lower tokens is positive;
    // adding redundant steps without verification or error reduction is penalized!
    let efficiencySignal = 0;
    if (candErrors < baseErrors) efficiencySignal += 0.30;
    if (candVerify > baseVerify) efficiencySignal += 0.35;
    if (candRecoveries > baseRecoveries && candErrors <= baseErrors) efficiencySignal += 0.15;
    if (candTools.length > 0 && candTools.length < baseTools.length && candErrors <= baseErrors && candVerify >= baseVerify) {
        efficiencySignal += 0.20; // leaner & cleaner
    } else if (candTools.length > baseTools.length + 3 && candVerify <= baseVerify && candErrors >= baseErrors) {
        efficiencySignal -= 0.25; // redundant tool bloat!
    }
    if (tokenRatio <= 0.90 && candVerify >= baseVerify) efficiencySignal += 0.15;
    if (tokenRatio > 1.35) efficiencySignal -= 0.20;

    const behavioralScoreDelta = round4(Math.max(-1, Math.min(1, efficiencySignal)));

    return {
        evidenceClass: 'SUPPORTING_BEHAVIORAL_CONTRAST_ONLY',
        provesFactualCorrectness: false,
        toolDiff: { addedTools, removedTools, sequenceChanged, baselineStepCount: baseTools.length, candidateStepCount: candTools.length, stepDelta },
        errorAndRecoveryDiff: { baselineErrors: baseErrors, candidateErrors: candErrors, errorDelta, baselineRecoveries: baseRecoveries, candidateRecoveries: candRecoveries },
        verificationDiff: { baselineVerificationAttempts: baseVerify, candidateVerificationAttempts: candVerify, verificationDelta },
        resourceDiff: { baselineTokens: baseTokens, candidateTokens: candTokens, tokenRatio, baselineLatencyMs: baseLatency, candidateLatencyMs: candLatency },
        behavioralScoreDelta,
        summary: behavioralScoreDelta > 0.05
            ? `Improved execution behavior (+${behavioralScoreDelta}; errDelta=${errorDelta}, verDelta=${verificationDelta}, tokenRatio=${tokenRatio})`
            : (behavioralScoreDelta < -0.05
                ? `Degraded/bloated behavior (${behavioralScoreDelta}; stepDelta=${stepDelta}, tokenRatio=${tokenRatio})`
                : 'Behaviorally neutral')
    };
}

class RecursiveHarnessOptimizer {
    /**
     * @param {object} [options]
     */
    constructor(options = {}) {
        this.baseDir = path.resolve(options.baseDir || process.cwd());
        this.registry = options.registry || new HarnessRegistry(this.baseDir);
        this.proposer = options.proposer || new HarnessProposer({
            registry: this.registry,
            llmProposer: options.llmProposer || null
        });
        this.evaluator = options.evaluator || new HarnessEvaluator();
        this.composer = options.composer || new HarnessComposer({ registry: this.registry, evaluator: this.evaluator });
        this.lessonsPath = path.join(this.baseDir, 'memory', 'harness', 'recursive_lessons.json');
        this.historyPath = path.join(this.baseDir, 'memory', 'harness', 'recursive_runs.json');
        this.estimatedCostPer1MTokens = Number(options.estimatedCostPer1MTokens || 0.12);
    }

    _readLessons() {
        const d = readJsonSafe(this.lessonsPath, { lessons: [] });
        return Array.isArray(d?.lessons) ? d.lessons : [];
    }

    _saveLesson(lesson) {
        const lessons = this._readLessons();
        lessons.push({ ...lesson, savedAt: new Date().toISOString() });
        fs.mkdirSync(path.dirname(this.lessonsPath), { recursive: true });
        atomicWriteJson(this.lessonsPath, { updatedAt: new Date().toISOString(), lessons: lessons.slice(-200) });
    }

    _saveRunRecord(record) {
        const prev = readJsonSafe(this.historyPath, { runs: [] });
        const runs = Array.isArray(prev?.runs) ? prev.runs : [];
        runs.push(record);
        fs.mkdirSync(path.dirname(this.historyPath), { recursive: true });
        atomicWriteJson(this.historyPath, { updatedAt: new Date().toISOString(), runs: runs.slice(-100) });
    }

    /**
     * Retrieve persistent cross-run improvement lessons strictly matching domain applicability
     * (prevents coding edits from blindly mutating research behavior without cross-domain proof!).
     */
    getApplicableLessons(domain = 'general', { includeCrossDomainValidated = true } = {}) {
        return this._readLessons().filter(l => {
            if (l.rejected || l.overfitted) return false;
            if (l.domain === domain || l.scope === 'general') return true;
            if (includeCrossDomainValidated && Array.isArray(l.validatedTransferDomains) && l.validatedTransferDomains.includes(domain)) {
                return true;
            }
            return false;
        });
    }

    /**
     * Execute Multi-Round Budget-Aware Recursive Harness Optimization:
     *   OBSERVE -> GENERATE CANDIDATES -> PROBE -> CONTRAST -> COMPOSE -> EVALUATE -> ADOPT/REJECT
     */
    async runRecursiveOptimization({
        domain = 'general',
        evalTasks = [],
        crossDomainCheckTasks = [],
        probeExecutor,
        explorationMode = EXPLORATION_MODES.ADAPTIVE_HYBRID,
        budgets = {},
        requireHumanApproval = false,
        humanApproved = false
    } = {}) {
        if (typeof probeExecutor !== 'function') {
            throw new Error('RecursiveHarnessOptimizer requires a real probeExecutor(harnessSnapshot, task)');
        }
        if (!Array.isArray(evalTasks) || evalTasks.length < 2) {
            return {
                adopted: false,
                reason: 'insufficient_eval_tasks (require >= 2 tasks to prevent single-task overfitting)',
                roundsExecuted: 0
            };
        }

        const runId = `rec_opt_${Date.now()}`;
        const startMs = Date.now();
        const maxRecursionDepth = Math.max(1, Math.min(5, Number(budgets.maxRecursionDepth || 3)));
        const maxCandidatesPerRound = Math.max(1, Math.min(4, Number(budgets.maxCandidates || 3)));
        const maxApiCalls = Number(budgets.maxApiCalls || 60);
        const maxTokens = Number(budgets.maxTokens || 350000);
        const maxCostUsd = Number(budgets.maxCostUsd || 0.25);
        const maxLatencyMs = Number(budgets.maxLatencyMs || 240000);
        const minGainToContinue = Number(budgets.earlyStopMinGain ?? 0.015);

        let apiCallsUsed = 0;
        let tokensUsed = 0;
        let earlyStoppedReason = null;

        const budgetExceeded = () => {
            const estCost = (tokensUsed / 1e6) * this.estimatedCostPer1MTokens;
            if (apiCallsUsed >= maxApiCalls) return 'max_api_calls_reached';
            if (tokensUsed >= maxTokens) return 'max_tokens_reached';
            if (estCost >= maxCostUsd) return 'max_cost_reached';
            if ((Date.now() - startMs) >= maxLatencyMs) return 'max_latency_reached';
            return null;
        };

        const evaluateHarness = async (harnessSnap, tasks, label) => {
            const rows = [];
            for (const t of tasks) {
                const bStop = budgetExceeded();
                if (bStop) {
                    earlyStoppedReason = bStop;
                    break;
                }
                apiCallsUsed++;
                const t0 = Date.now();
                const r = await probeExecutor(harnessSnap, t, { label, runId });
                const tok = Number(r?.tokens || 0);
                tokensUsed += tok;
                rows.push({
                    taskId: t.id,
                    passed: Boolean(r?.passed),
                    evidenceVerified: Boolean(r?.evidenceVerified),
                    evidenceScore: typeof r?.evidenceScore === 'number' ? r.evidenceScore : 0,
                    toolsUsed: Array.isArray(r?.toolsUsed) ? r.toolsUsed : [],
                    errorCount: Number(r?.errorCount ?? (Array.isArray(r?.errors) ? r.errors.length : 0)),
                    recoveryCount: Number(r?.recoveryCount || 0),
                    verificationAttempts: Number(r?.verificationAttempts ?? (r?.evidenceVerified ? 1 : 0)),
                    tokens: tok,
                    latencyMs: Number(r?.latencyMs ?? (Date.now() - t0))
                });
            }
            const n = rows.length;
            const passRate = n > 0 ? round4(rows.filter(x => x.passed).length / n) : 0;
            const verifiedRate = n > 0 ? round4(rows.filter(x => x.passed && x.evidenceVerified).length / n) : 0;
            const avgEvidence = n > 0 ? round4(rows.reduce((s, x) => s + x.evidenceScore, 0) / n) : 0;
            const avgTokens = n > 0 ? Math.round(rows.reduce((s, x) => s + x.tokens, 0) / n) : 0;
            const avgLatencyMs = n > 0 ? Math.round(rows.reduce((s, x) => s + x.latencyMs, 0) / n) : 0;
            const compositeScore = round4(verifiedRate * 0.50 + passRate * 0.25 + avgEvidence * 0.25);
            return { label, count: n, passRate, verifiedRate, avgEvidence, avgTokens, avgLatencyMs, compositeScore, rows };
        };

        // Baseline observation
        const initialActive = this.registry.getActiveSnapshot();
        let incumbentSnap = initialActive;
        let incumbentEval = await evaluateHarness(incumbentSnap, evalTasks, 'baseline');
        const initialBaselineEval = incumbentEval;

        const roundReports = [];
        const allCandidateRecords = [];
        let bestCandidateOverall = null;
        let roundsExecuted = 0;

        for (let round = 1; round <= maxRecursionDepth; round++) {
            const bStop = budgetExceeded();
            if (bStop) {
                earlyStoppedReason = bStop;
                break;
            }
            roundsExecuted++;

            // 1. OBSERVE -> GENERATE CANDIDATES (informed by persistent prior lessons for this domain!)
            const priorLessons = this.getApplicableLessons(domain);
            const syntheticTraces = incumbentEval.rows.map(r => ({
                domain,
                qualityScore: Math.round(r.evidenceScore * 100),
                tokensUsed: r.tokens,
                tokenBudget: 18000,
                latencyMs: r.latencyMs,
                latencyBudgetMs: 25000,
                toolCalls: r.toolsUsed.map(n => ({ name: n })),
                verification: { verified: r.evidenceVerified },
                errors: r.errorCount > 0 ? ['runtime_error'] : []
            }));
            const propRes = await this.proposer.propose({
                traces: syntheticTraces,
                domain,
                maxCandidates: maxCandidatesPerRound,
                priorLessons
            });
            const candidates = (propRes.candidates || []).slice(0, maxCandidatesPerRound);
            if (candidates.length === 0) {
                earlyStoppedReason = 'no_valid_candidates_generated';
                break;
            }

            // 2. PROBE + BEHAVIORAL CONTRAST (parallel or sequential exploration)
            const evalOneCandidate = async (cand) => {
                const candSnap = { ...incumbentSnap, version: `${incumbentSnap.version}-r${round}-${cand.candidateId}`, components: cand.components };
                const candEval = await evaluateHarness(candSnap, evalTasks, `r${round}_${cand.candidateId}`);

                // Per-task Behavioral Contrast vs current incumbent
                const contrasts = candEval.rows.map((cr, idx) => computeBehavioralContrast(incumbentEval.rows[idx] || {}, cr));
                const meanBehavioralDelta = contrasts.length > 0
                    ? round4(contrasts.reduce((s, c) => s + c.behavioralScoreDelta, 0) / contrasts.length)
                    : 0;

                // Regression count vs incumbent
                let regressions = 0;
                for (let i = 0; i < candEval.rows.length; i++) {
                    const bRow = incumbentEval.rows[i];
                    const cRow = candEval.rows[i];
                    if (bRow && bRow.passed && bRow.evidenceVerified && (!cRow.passed || !cRow.evidenceVerified)) {
                        regressions++;
                    }
                }
                const verifiedDelta = round4(candEval.verifiedRate - incumbentEval.verifiedRate);
                const compositeDelta = round4(candEval.compositeScore - incumbentEval.compositeScore);
                const estCandCostUsd = Math.max(1e-6, (candEval.avgTokens / 1e6) * this.estimatedCostPer1MTokens);
                const verifiedGainPerDollar = round4(verifiedDelta / estCandCostUsd);

                const record = {
                    round,
                    candidateId: cand.candidateId,
                    parentVersion: incumbentSnap.version,
                    modifiedComponents: cand.diff?.modified || Object.keys(cand.edits || {}),
                    hypothesis: cand.rationale,
                    expectedImprovement: cand.expectedMetrics,
                    experimentDesign: { explorationMode, evalTaskCount: evalTasks.length },
                    behavioralContrast: { meanBehavioralDelta, perTask: contrasts },
                    taskResults: candEval,
                    verifiedDelta,
                    compositeDelta,
                    verifiedGainPerDollar,
                    regressions,
                    candidate: cand,
                    snapshot: candSnap
                };
                allCandidateRecords.push(record);
                return record;
            };

            let roundCandRecords = [];
            const useParallel = explorationMode === EXPLORATION_MODES.PARALLEL
                || (explorationMode === EXPLORATION_MODES.ADAPTIVE_HYBRID && round === 1 && candidates.length >= 2);
            if (useParallel) {
                roundCandRecords = await Promise.all(candidates.map(evalOneCandidate));
            } else {
                for (const cand of candidates) {
                    if (budgetExceeded()) break;
                    roundCandRecords.push(await evalOneCandidate(cand));
                }
            }

            // 3. COMPOSE promising non-regressing candidates if >= 2 improved
            const winners = roundCandRecords
                .filter(r => r.regressions === 0 && (r.compositeDelta > 0 || (r.compositeDelta >= 0 && r.behavioralContrast.meanBehavioralDelta > 0.08)))
                .sort((a, b) => (b.compositeDelta - a.compositeDelta) || (b.verifiedGainPerDollar - a.verifiedGainPerDollar));

            let roundChampion = winners[0] || null;
            if (winners.length >= 2 && !budgetExceeded()) {
                try {
                    const comp = this.composer.compose({
                        baselineComponents: incumbentSnap.components,
                        evaluatedCandidates: winners.slice(0, 2).map(w => ({
                            candidate: w.candidate,
                            metrics: { weightedScore: w.taskResults.compositeScore * 100, tokens: w.taskResults.avgTokens }
                        }))
                    });
                    if (comp?.composedComponents) {
                        const compSnap = { ...incumbentSnap, version: `${incumbentSnap.version}-r${round}-composed`, components: comp.composedComponents };
                        const compEval = await evaluateHarness(compSnap, evalTasks, `r${round}_composed`);
                        const compDelta = round4(compEval.compositeScore - incumbentEval.compositeScore);
                        if (compDelta >= roundChampion.compositeDelta) {
                            roundChampion = {
                                round,
                                candidateId: `composed_r${round}`,
                                parentVersion: incumbentSnap.version,
                                modifiedComponents: comp.appliedIds || ['composed'],
                                hypothesis: 'Composed top non-regressing candidates for synergistic gain',
                                behavioralContrast: { meanBehavioralDelta: 0, perTask: [] },
                                taskResults: compEval,
                                verifiedDelta: round4(compEval.verifiedRate - incumbentEval.verifiedRate),
                                compositeDelta: compDelta,
                                regressions: 0,
                                candidate: { candidateId: `composed_r${round}`, edits: {}, components: comp.composedComponents, rationale: 'Multi-candidate composition' },
                                snapshot: compSnap
                            };
                        }
                    }
                } catch (_) {}
            }

            roundReports.push({
                round,
                explorationModeUsed: useParallel ? EXPLORATION_MODES.PARALLEL : EXPLORATION_MODES.SEQUENTIAL,
                candidatesTested: roundCandRecords.length,
                championId: roundChampion?.candidateId || null,
                championCompositeDelta: roundChampion?.compositeDelta || 0,
                championVerifiedDelta: roundChampion?.verifiedDelta || 0
            });

            if (!roundChampion || roundChampion.compositeDelta < minGainToContinue) {
                earlyStoppedReason = !roundChampion ? 'no_improving_candidate' : `early_stop_marginal_gain (${roundChampion.compositeDelta} < ${minGainToContinue})`;
                break;
            }

            // Advance recursion incumbent to roundChampion for next round!
            incumbentSnap = roundChampion.snapshot;
            incumbentEval = roundChampion.taskResults;
            bestCandidateOverall = roundChampion;
        }

        // 4. CROSS-DOMAIN GENERALIZATION & OVERFITTING CHECK before adoption
        let crossDomainCheck = { checked: false, passed: true, regressions: 0 };
        if (bestCandidateOverall && Array.isArray(crossDomainCheckTasks) && crossDomainCheckTasks.length > 0 && !budgetExceeded()) {
            const baseCross = await evaluateHarness(initialActive, crossDomainCheckTasks, 'cross_baseline');
            const candCross = await evaluateHarness(bestCandidateOverall.snapshot, crossDomainCheckTasks, 'cross_candidate');
            let crossReg = 0;
            for (let i = 0; i < candCross.rows.length; i++) {
                if (baseCross.rows[i]?.passed && !candCross.rows[i]?.passed) crossReg++;
            }
            crossDomainCheck = {
                checked: true,
                baselineVerifiedRate: baseCross.verifiedRate,
                candidateVerifiedRate: candCross.verifiedRate,
                regressions: crossReg,
                passed: crossReg === 0 && candCross.compositeScore >= baseCross.compositeScore - 0.02
            };
        }

        const netCompositeGain = round4(incumbentEval.compositeScore - initialBaselineEval.compositeScore);
        const netVerifiedGain = round4(incumbentEval.verifiedRate - initialBaselineEval.verifiedRate);
        const highRiskNeedsApproval = bestCandidateOverall
            ? this.registry.requiresHumanApprovalForEdits(bestCandidateOverall.candidate?.edits || {}).requiresApproval
            : false;
        const needsApproval = (requireHumanApproval || highRiskNeedsApproval) && !humanApproved;

        let adopted = false;
        let adoptedVersion = null;
        let adoptionReason = 'no_net_gain';

        if (bestCandidateOverall && netCompositeGain > 0 && crossDomainCheck.passed) {
            if (needsApproval) {
                adoptionReason = 'WAITING_FOR_HUMAN_APPROVAL';
            } else {
                const created = this.registry.commitVersion(bestCandidateOverall.snapshot.components, {
                    author: 'recursive_optimizer',
                    rationale: `RecursiveHarnessOptimizer (${roundsExecuted} rounds): +${netCompositeGain} composite, +${netVerifiedGain} verified`,
                    activate: true,
                    metrics: {
                        weightedScore: round4(incumbentEval.compositeScore * 100),
                        verifiedSuccessRate: incumbentEval.verifiedRate,
                        avgTokens: incumbentEval.avgTokens
                    }
                });
                adopted = true;
                adoptedVersion = created.version;
                adoptionReason = 'ADOPTED_VERIFIED_RECURSIVE_IMPROVEMENT';

                // Persistent Harness-Level Lesson (strictly domain-scoped unless cross-domain verified!)
                this._saveLesson({
                    runId,
                    domain,
                    scope: crossDomainCheck.checked && crossDomainCheck.passed ? 'general' : 'domain',
                    validatedTransferDomains: crossDomainCheck.checked && crossDomainCheck.passed ? ['general', domain] : [domain],
                    modifiedComponents: bestCandidateOverall.modifiedComponents,
                    hypothesis: bestCandidateOverall.hypothesis,
                    netCompositeGain,
                    netVerifiedGain,
                    adoptedVersion,
                    overfitted: false
                });
            }
        } else if (bestCandidateOverall && !crossDomainCheck.passed) {
            adoptionReason = 'REJECTED_CROSS_DOMAIN_REGRESSION';
            this._saveLesson({
                runId,
                domain,
                modifiedComponents: bestCandidateOverall.modifiedComponents,
                hypothesis: bestCandidateOverall.hypothesis,
                rejected: true,
                overfitted: true,
                reason: 'Failed cross-domain generalization check'
            });
        }

        const finalReport = {
            runId,
            domain,
            explorationMode,
            roundsExecuted,
            earlyStoppedReason,
            baselineEval: {
                version: initialActive.version,
                passRate: initialBaselineEval.passRate,
                verifiedRate: initialBaselineEval.verifiedRate,
                avgEvidence: initialBaselineEval.avgEvidence,
                avgTokens: initialBaselineEval.avgTokens,
                compositeScore: initialBaselineEval.compositeScore
            },
            finalEval: {
                passRate: incumbentEval.passRate,
                verifiedRate: incumbentEval.verifiedRate,
                avgEvidence: incumbentEval.avgEvidence,
                avgTokens: incumbentEval.avgTokens,
                compositeScore: incumbentEval.compositeScore
            },
            netCompositeGain,
            netVerifiedGain,
            crossDomainCheck,
            adopted,
            adoptedVersion,
            adoptionReason,
            budgetTelemetry: {
                apiCallsUsed,
                maxApiCalls,
                tokensUsed,
                maxTokens,
                estimatedCostUsd: round4((tokensUsed / 1e6) * this.estimatedCostPer1MTokens),
                maxCostUsd,
                elapsedMs: Date.now() - startMs,
                maxLatencyMs
            },
            rounds: roundReports,
            candidates: allCandidateRecords.map(c => ({
                round: c.round,
                candidateId: c.candidateId,
                parentVersion: c.parentVersion,
                modifiedComponents: c.modifiedComponents,
                hypothesis: c.hypothesis,
                verifiedDelta: c.verifiedDelta,
                compositeDelta: c.compositeDelta,
                verifiedGainPerDollar: c.verifiedGainPerDollar,
                regressions: c.regressions,
                behavioralDelta: c.behavioralContrast.meanBehavioralDelta
            }))
        };
        this._saveRunRecord(finalReport);
        return finalReport;
    }
}

module.exports = {
    RecursiveHarnessOptimizer,
    computeBehavioralContrast,
    EXPLORATION_MODES
};
