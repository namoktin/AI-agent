/**
 * core/evolution/UnifiedMemorySystem.js
 * Level 7 Multi-Tier Memory Architecture:
 *  1. Working Memory: Active task goal, subgoals, step outputs, unresolved errors, predictions.
 *  2. Episodic Memory: Timestamped task episodes (situation, actions, tools, errors, recovery, predictionError).
 *  3. Semantic Memory: Epistemic-tagged claims/concepts (OBSERVED | INFERRED | HYPOTHESIS | VERIFIED) with contradiction tracking.
 *  4. Procedural Memory: Reusable multi-step strategies with success stats & negative avoidWhen guards.
 *  5. Tool Memory: Empirical tool reliability, error modes, fallbacks, latency, & staleness expiry.
 *  6. Memory Relationship Graph: Directed/undirected associative links (taskType <-> episode <-> tool <-> strategy <-> claim <-> error).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteJson, readJsonSafe } = require('../harness/HarnessLifecycle');
const { detectInterSourceContradictions, buildSourceSegments } = require('../harness/EvidenceQualityAssessor');

const EPISTEMIC_STATES = Object.freeze({
    OBSERVED: 'OBSERVED',
    INFERRED: 'INFERRED',
    HYPOTHESIS: 'HYPOTHESIS',
    VERIFIED: 'VERIFIED'
});

const DEFAULT_CONCEPT_SYNONYMS = Object.freeze({
    web: ['webpage', 'url', 'http', 'scrape', 'crawl', 'fetch', 'website', 'browser'],
    spreadsheet: ['excel', 'xlsx', 'csv', 'table', 'sheet', 'tabular', 'workbook'],
    document: ['pdf', 'paper', 'manuscript', 'arxiv', 'doi', 'article', 'report'],
    code: ['script', 'python', 'javascript', 'node', 'debug', 'algorithm', 'function', 'compile'],
    recovery: ['retry', 'fallback', 'timeout', 'rate_limit', '429', '503', 'error', 'heal'],
    verification: ['verify', 'audit', 'evidence', 'citation', 'checksum', 'assert', 'validate'],
    math: ['calculate', 'compute', 'ratio', 'percentage', 'mean', 'probability', 'statistics']
});

const TOKEN_STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'about', 'using',
    'make', 'find', 'give', 'tell', 'what', 'which', 'when', 'where', 'how', 'why', 'who',
    'là', 'của', 'và', 'các', 'cho', 'với', 'trong', 'một', 'những', 'để', 'theo', 'khi'
]);

function tokenizeNormalized(text = '') {
    const raw = String(text || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 2 && !TOKEN_STOPWORDS.has(w));

    // Expand canonical concept anchors so differently phrased queries still connect
    const expanded = new Set(raw);
    for (const [concept, words] of Object.entries(DEFAULT_CONCEPT_SYNONYMS)) {
        if (raw.some(tok => tok === concept || words.includes(tok))) {
            expanded.add(`concept:${concept}`);
        }
    }
    return Array.from(expanded);
}

function jaccardAndCosineSimilarity(tokensA = [], tokensB = []) {
    if (!tokensA.length || !tokensB.length) return 0;
    const setA = new Set(tokensA);
    const setB = new Set(tokensB);
    let inter = 0;
    for (const t of setA) {
        if (setB.has(t)) inter++;
    }
    if (inter === 0) return 0;
    const cosine = inter / Math.sqrt(setA.size * setB.size);
    const jaccard = inter / (setA.size + setB.size - inter);
    return Math.round((cosine * 0.7 + jaccard * 0.3) * 10000) / 10000;
}

function stableId(prefix, payload) {
    const h = crypto.createHash('sha1').update(String(payload || Date.now())).digest('hex').slice(0, 10);
    return `${prefix}_${h}`;
}

class UnifiedMemorySystem {
    /**
     * @param {string} baseDir
     * @param {object} [options]
     */
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.evolutionDir = options.evolutionDir || path.join(this.baseDir, 'memory', 'evolution');
        this.experiencesPath = options.experiencesPath || path.join(this.baseDir, 'memory', 'experiences.json');
        this.skillLibrary = options.skillLibrary || null;

        this.episodicPath = path.join(this.evolutionDir, 'episodic_memory.json');
        this.semanticPath = path.join(this.evolutionDir, 'semantic_memory.json');
        this.proceduralPath = path.join(this.evolutionDir, 'procedural_memory.json');
        this.toolMemoryPath = path.join(this.evolutionDir, 'tool_memory.json');
        this.graphPath = path.join(this.evolutionDir, 'memory_graph.json');
        this.workingDir = path.join(this.evolutionDir, 'working');

        fs.mkdirSync(this.evolutionDir, { recursive: true });
        fs.mkdirSync(this.workingDir, { recursive: true });

        this.workingSessions = new Map();
        this.maxEpisodes = Number(options.maxEpisodes || 300);
        this.maxSemantic = Number(options.maxSemantic || 400);
        this.maxProcedural = Number(options.maxProcedural || 150);
        this.toolStaleMs = Number(options.toolStaleMs || 7 * 24 * 3600 * 1000);
    }

    // =========================================================================
    // 1. WORKING MEMORY (Active Task Scope)
    // =========================================================================
    createWorkingMemory({ taskId, sessionId = null, goal = '', features = null, plan = null } = {}) {
        const id = String(taskId || `wm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
        const wm = {
            taskId: id,
            sessionId,
            goal: String(goal || ''),
            features: features || null,
            plan: plan || null,
            subgoals: [],
            stepResults: [],
            toolObservations: [],
            unresolvedErrors: [],
            hypotheses: [],
            predictions: null,
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };
        this.workingSessions.set(id, wm);
        return wm;
    }

    getWorkingMemory(taskId) {
        if (!taskId) return null;
        if (this.workingSessions.has(taskId)) return this.workingSessions.get(taskId);
        const fp = path.join(this.workingDir, `${String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
        return readJsonSafe(fp, null);
    }

    updateWorkingMemory(taskId, patch = {}, persist = false) {
        const wm = this.getWorkingMemory(taskId) || this.createWorkingMemory({ taskId });
        if (patch.subgoals) wm.subgoals = patch.subgoals;
        if (patch.plan) wm.plan = patch.plan;
        if (patch.features) wm.features = patch.features;
        if (patch.predictions) wm.predictions = patch.predictions;
        if (patch.stepResult) wm.stepResults.push({ ts: new Date().toISOString(), ...patch.stepResult });
        if (patch.toolObservation) wm.toolObservations.push({ ts: new Date().toISOString(), ...patch.toolObservation });
        if (patch.error) wm.unresolvedErrors.push({ ts: new Date().toISOString(), error: String(patch.error) });
        if (patch.resolvedError) {
            wm.unresolvedErrors = wm.unresolvedErrors.filter(e => !e.error.includes(String(patch.resolvedError)));
        }
        if (patch.hypothesis) {
            wm.hypotheses.push({
                ts: new Date().toISOString(),
                epistemicState: EPISTEMIC_STATES.HYPOTHESIS,
                text: String(patch.hypothesis)
            });
        }
        wm.updatedAt = new Date().toISOString();
        this.workingSessions.set(taskId, wm);
        if (persist) {
            const fp = path.join(this.workingDir, `${String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
            atomicWriteJson(fp, wm);
        }
        return wm;
    }

    clearWorkingMemory(taskId) {
        this.workingSessions.delete(taskId);
        const fp = path.join(this.workingDir, `${String(taskId || '').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
        if (fs.existsSync(fp)) {
            try { fs.unlinkSync(fp); } catch (_) {}
        }
    }

    // =========================================================================
    // 2. EPISODIC MEMORY (Read/Record + Non-Destructive Legacy Seed Bridge)
    // =========================================================================
    _readEpisodes() {
        const data = readJsonSafe(this.episodicPath, { episodes: [] });
        return Array.isArray(data.episodes) ? data.episodes : [];
    }

    _writeEpisodes(episodes) {
        atomicWriteJson(this.episodicPath, {
            updatedAt: new Date().toISOString(),
            count: episodes.length,
            episodes: episodes.slice(-this.maxEpisodes)
        });
    }

    recordEpisode(raw = {}) {
        const epistemicState = EPISTEMIC_STATES[raw.epistemicState] ||
            (raw.verified ? EPISTEMIC_STATES.VERIFIED : (raw.observedOnly ? EPISTEMIC_STATES.OBSERVED : EPISTEMIC_STATES.INFERRED));
        const goalText = String(raw.goal || raw.task || '').trim();
        const domain = String(raw.domain || raw.features?.domain || 'general').toLowerCase();
        const ep = {
            episodeId: raw.episodeId || `ep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: raw.timestamp || new Date().toISOString(),
            origin: String(raw.origin || 'execution'),
            taskId: raw.taskId || null,
            domain,
            modality: String(raw.modality || raw.features?.modality || 'general'),
            goal: goalText.slice(0, 600),
            featureSignature: raw.features?.signatureKey || `${domain}:${raw.modality || 'general'}`,
            features: raw.features || null,
            strategyUsed: String(raw.strategyUsed || raw.mode || 'adaptive'),
            actions: Array.isArray(raw.actions) ? raw.actions.slice(0, 20) : [],
            toolsUsed: Array.isArray(raw.toolsUsed) ? Array.from(new Set(raw.toolsUsed)) : [],
            errors: Array.isArray(raw.errors) ? raw.errors.slice(0, 10) : [],
            recoveryActions: Array.isArray(raw.recoveryActions) ? raw.recoveryActions.slice(0, 10) : [],
            outcome: {
                taskCompleted: Boolean(raw.outcome?.taskCompleted ?? raw.taskCompleted),
                outputValidated: Boolean(raw.outcome?.outputValidated ?? raw.outputValidated),
                evidenceVerified: Boolean(raw.outcome?.evidenceVerified ?? raw.evidenceVerified),
                success: Boolean(raw.outcome?.success ?? raw.success),
                evidenceScore: Number(raw.outcome?.evidenceScore ?? raw.evidenceScore ?? 0),
                latencyMs: Number(raw.outcome?.latencyMs ?? raw.latencyMs ?? 0),
                totalTokens: Number(raw.outcome?.totalTokens ?? raw.totalTokens ?? 0)
            },
            lesson: String(raw.lesson || raw.takeaway || '').slice(0, 700),
            epistemicState,
            verified: epistemicState === EPISTEMIC_STATES.VERIFIED,
            predictionError: Number.isFinite(Number(raw.predictionError)) ? Number(raw.predictionError) : 0,
            importanceScore: Number.isFinite(Number(raw.importanceScore)) ? Number(raw.importanceScore) : (raw.verified ? 0.8 : 0.45),
            confidence: Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : (raw.verified ? 0.85 : 0.4),
            reuseCount: Number(raw.reuseCount || 0),
            reuseSuccesses: Number(raw.reuseSuccesses || 0),
            decayWeight: Number(raw.decayWeight ?? 1.0),
            lastUsedAt: raw.lastUsedAt || null,
            tokens: tokenizeNormalized(`${goalText} ${raw.lesson || ''} ${(raw.toolsUsed || []).join(' ')} ${domain}`),
            quarantined: Boolean(raw.quarantined)
        };

        const episodes = this._readEpisodes();
        episodes.push(ep);
        this._writeEpisodes(episodes);

        // Link inside Relationship Graph automatically
        this._linkEpisodeInGraph(ep);
        return ep;
    }

    /**
     * Read legacy read-only experiences.json entries cleanly without mutating the 49 curated rows.
     */
    getLegacyExperiencesReadOnly() {
        const raw = readJsonSafe(this.experiencesPath, []);
        return Array.isArray(raw) ? raw : [];
    }

    // =========================================================================
    // 3. SEMANTIC MEMORY (Verified Facts & Generalized Principles + Contradiction Detection)
    // =========================================================================
    _readSemantic() {
        const data = readJsonSafe(this.semanticPath, { entries: [] });
        return Array.isArray(data.entries) ? data.entries : [];
    }

    _writeSemantic(entries) {
        atomicWriteJson(this.semanticPath, {
            updatedAt: new Date().toISOString(),
            count: entries.length,
            entries: entries.slice(-this.maxSemantic)
        });
    }

    upsertSemanticKnowledge({
        concept = 'general',
        statement = '',
        domain = 'general',
        epistemicState = EPISTEMIC_STATES.HYPOTHESIS,
        confidence = 0.5,
        sources = [],
        origin = 'execution',
        ttlDays = 90
    } = {}) {
        const cleanStmt = String(statement || '').trim();
        if (!cleanStmt) return { saved: false, reason: 'empty_statement' };

        const resolvedState = EPISTEMIC_STATES[epistemicState] || EPISTEMIC_STATES.HYPOTHESIS;
        // Safety Rule: External/unverified claims NEVER enter as VERIFIED without corroborated sources
        const hasRealSource = Array.isArray(sources) && sources.some(s => s && (s.url || s.tool || s.verified));
        const finalState = (resolvedState === EPISTEMIC_STATES.VERIFIED && !hasRealSource && confidence < 0.7)
            ? EPISTEMIC_STATES.HYPOTHESIS
            : resolvedState;

        const entries = this._readSemantic();
        const stmtTokens = tokenizeNormalized(`${concept} ${cleanStmt} ${domain}`);
        let duplicateIdx = -1;
        const contradictions = [];

        for (let i = 0; i < entries.length; i++) {
            const existing = entries[i];
            if (existing.quarantined) continue;
            const sim = jaccardAndCosineSimilarity(stmtTokens, existing.tokens || tokenizeNormalized(existing.statement));
            if (sim >= 0.78 && existing.domain === domain) {
                const segs = buildSourceSegments({ evidenceItems: [existing.statement, cleanStmt] });
                const conflictCheck = detectInterSourceContradictions(segs);
                if (conflictCheck.length === 0) {
                    duplicateIdx = i;
                } else {
                    contradictions.push({ entryId: existing.id, conflicts: conflictCheck });
                }
            } else if (sim >= 0.42) {
                const segs = buildSourceSegments({ evidenceItems: [existing.statement, cleanStmt] });
                const conflictCheck = detectInterSourceContradictions(segs);
                if (conflictCheck.length > 0) {
                    contradictions.push({ entryId: existing.id, conflicts: conflictCheck });
                }
            }
        }

        if (duplicateIdx >= 0) {
            const cur = entries[duplicateIdx];
            const stateRank = { HYPOTHESIS: 1, INFERRED: 2, OBSERVED: 3, VERIFIED: 4 };
            if ((stateRank[finalState] || 0) >= (stateRank[cur.epistemicState] || 0)) {
                cur.epistemicState = finalState;
                cur.confidence = Math.max(cur.confidence, Number(confidence || 0.5));
            }
            cur.reinforcements = (cur.reinforcements || 1) + 1;
            cur.sources = Array.from(new Set([...(cur.sources || []), ...(sources || []).map(s => (typeof s === 'string' ? s : s.url || s.source || JSON.stringify(s))).filter(Boolean)])).slice(0, 12);
            cur.updatedAt = new Date().toISOString();
            this._writeSemantic(entries);
            return { saved: true, merged: true, entry: cur, contradictions };
        }

        const entry = {
            id: stableId('sem', `${domain}:${concept}:${cleanStmt}`),
            concept: String(concept || 'general').toLowerCase(),
            domain: String(domain || 'general').toLowerCase(),
            statement: cleanStmt.slice(0, 800),
            epistemicState: finalState,
            verified: finalState === EPISTEMIC_STATES.VERIFIED,
            confidence: Math.round(Math.max(0, Math.min(1, Number(confidence || 0.5))) * 1000) / 1000,
            sources: (sources || []).map(s => (typeof s === 'string' ? s : s.url || s.source || JSON.stringify(s))).filter(Boolean).slice(0, 10),
            origin,
            ttlDays: Number(ttlDays || 90),
            contradictoryTo: contradictions.map(c => c.entryId),
            reinforcements: 1,
            decayWeight: 1.0,
            tokens: stmtTokens,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            quarantined: false
        };

        // Mark older unverified conflicting entries with reciprocal contradiction link
        for (const c of contradictions) {
            const target = entries.find(e => e.id === c.entryId);
            if (target) {
                target.contradictoryTo = Array.from(new Set([...(target.contradictoryTo || []), entry.id]));
                if (finalState === EPISTEMIC_STATES.VERIFIED && target.epistemicState !== EPISTEMIC_STATES.VERIFIED) {
                    target.supersededBy = entry.id;
                    target.decayWeight = Math.min(target.decayWeight || 1, 0.35);
                }
            }
        }

        entries.push(entry);
        this._writeSemantic(entries);
        this._linkSemanticInGraph(entry);
        return { saved: true, merged: false, entry, contradictions };
    }

    // =========================================================================
    // 4. PROCEDURAL MEMORY (Strategies & Negative Guards)
    // =========================================================================
    _readProcedural() {
        const data = readJsonSafe(this.proceduralPath, { strategies: [] });
        return Array.isArray(data.strategies) ? data.strategies : [];
    }

    _writeProcedural(strategies) {
        atomicWriteJson(this.proceduralPath, {
            updatedAt: new Date().toISOString(),
            count: strategies.length,
            strategies: strategies.slice(-this.maxProcedural)
        });
    }

    upsertProceduralStrategy({
        strategyId = null,
        name = '',
        domain = 'general',
        featureSignature = '',
        recommendedTools = [],
        steps = [],
        avoidWhen = [],
        verified = false,
        success = true,
        latencyMs = 0,
        tokensUsed = 0
    } = {}) {
        // Hard Epistemic Guard: NEVER promote an unverified trial into a verified procedural recipe
        if (!verified && success) {
            return { saved: false, reason: 'unverified_outcome_cannot_promote_procedure' };
        }
        const id = strategyId || stableId('proc', `${domain}:${name || featureSignature}`);
        const list = this._readProcedural();
        let rec = list.find(s => s.strategyId === id);

        if (!rec) {
            rec = {
                strategyId: id,
                name: String(name || featureSignature || id),
                domain: String(domain || 'general').toLowerCase(),
                featureSignature: String(featureSignature || domain),
                recommendedTools: Array.isArray(recommendedTools) ? recommendedTools : [],
                steps: Array.isArray(steps) ? steps.slice(0, 12) : [],
                avoidWhen: Array.isArray(avoidWhen) ? avoidWhen.slice(0, 8) : [],
                verified: Boolean(verified),
                runs: 0,
                successes: 0,
                failures: 0,
                successRate: 0,
                wilsonScore: 0,
                avgLatencyMs: 0,
                avgTokens: 0,
                tokens: tokenizeNormalized(`${name} ${domain} ${featureSignature} ${(recommendedTools || []).join(' ')}`),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            };
            list.push(rec);
        }

        rec.runs += 1;
        if (success && verified) rec.successes += 1;
        else rec.failures += 1;

        if (!success && Array.isArray(avoidWhen) && avoidWhen.length > 0) {
            rec.avoidWhen = Array.from(new Set([...(rec.avoidWhen || []), ...avoidWhen])).slice(0, 10);
        }
        if (verified && Array.isArray(steps) && steps.length > 0 && success) {
            rec.steps = steps.slice(0, 12);
        }
        if (Array.isArray(recommendedTools) && recommendedTools.length > 0) {
            rec.recommendedTools = Array.from(new Set([...(rec.recommendedTools || []), ...recommendedTools])).slice(0, 8);
        }

        const n = rec.runs;
        rec.avgLatencyMs = Math.round(((rec.avgLatencyMs * (n - 1)) + Number(latencyMs || 0)) / n);
        rec.avgTokens = Math.round(((rec.avgTokens * (n - 1)) + Number(tokensUsed || 0)) / n);
        rec.successRate = Math.round((rec.successes / n) * 1000) / 1000;
        rec.wilsonScore = this._wilsonLowerBound(rec.successes, n);
        rec.verified = rec.verified || Boolean(verified && success);
        rec.updatedAt = new Date().toISOString();

        this._writeProcedural(list);
        this._linkProceduralInGraph(rec);
        return { saved: true, strategy: rec };
    }

    _wilsonLowerBound(pos, total, z = 1.96) {
        if (!total || total <= 0) return 0;
        const p = Math.max(0, Math.min(1, pos / total));
        const z2 = z * z;
        const denom = 1 + z2 / total;
        const center = p + z2 / (2 * total);
        const rad = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
        return Math.round(Math.max(0, Math.min(1, (center - rad) / denom)) * 1000) / 1000;
    }

    // =========================================================================
    // 5. TOOL MEMORY (Reliability, Errors, Fallback Map & Freshness Check)
    // =========================================================================
    _readTools() {
        const data = readJsonSafe(this.toolMemoryPath, { tools: {} });
        return (data && typeof data.tools === 'object' && data.tools) ? data.tools : {};
    }

    _writeTools(tools) {
        atomicWriteJson(this.toolMemoryPath, {
            updatedAt: new Date().toISOString(),
            tools
        });
    }

    recordToolOutcome({
        toolName,
        taskType = 'general',
        success = true,
        latencyMs = 0,
        errorCategory = null,
        errorMessage = null,
        fallbackToolUsed = null
    } = {}) {
        if (!toolName) return null;
        const key = String(toolName).toUpperCase().trim();
        const tools = this._readTools();
        const cur = tools[key] || {
            toolName: key,
            totalCalls: 0,
            successes: 0,
            failures: 0,
            successRate: 1.0,
            avgLatencyMs: 0,
            errorTaxonomy: {},
            taskTypes: {},
            recommendedFallbacks: [],
            lastCheckedAt: null,
            lastSuccessAt: null,
            lastError: null
        };

        cur.totalCalls += 1;
        if (success) {
            cur.successes += 1;
            cur.lastSuccessAt = new Date().toISOString();
        } else {
            cur.failures += 1;
            const cat = String(errorCategory || 'UNKNOWN_ERROR');
            cur.errorTaxonomy[cat] = (cur.errorTaxonomy[cat] || 0) + 1;
            cur.lastError = {
                category: cat,
                message: String(errorMessage || '').slice(0, 240),
                timestamp: new Date().toISOString()
            };
        }

        const tType = String(taskType || 'general').toLowerCase();
        const tt = cur.taskTypes[tType] || { calls: 0, successes: 0 };
        tt.calls += 1;
        if (success) tt.successes += 1;
        cur.taskTypes[tType] = tt;

        if (fallbackToolUsed && success) {
            cur.recommendedFallbacks = Array.from(new Set([...(cur.recommendedFallbacks || []), String(fallbackToolUsed).toUpperCase()])).slice(0, 5);
        }

        cur.avgLatencyMs = Math.round(((cur.avgLatencyMs * (cur.totalCalls - 1)) + Number(latencyMs || 0)) / cur.totalCalls);
        cur.successRate = Math.round((cur.successes / cur.totalCalls) * 1000) / 1000;
        cur.lastCheckedAt = new Date().toISOString();

        tools[key] = cur;
        this._writeTools(tools);
        this._addGraphEdge(`tool:${key}`, `tasktype:${tType}`, success ? 'EFFECTIVE_FOR' : 'STRUGGLES_ON', success ? 0.9 : 0.4);
        if (!success && errorCategory) {
            this._addGraphEdge(`tool:${key}`, `error:${errorCategory}`, 'COMMON_ERROR', 0.85);
        }
        return cur;
    }

    getToolProfile(toolName, nowMs = Date.now()) {
        if (!toolName) return null;
        const tools = this._readTools();
        const rec = tools[String(toolName).toUpperCase().trim()];
        if (!rec) return null;
        const lastMs = rec.lastCheckedAt ? Date.parse(rec.lastCheckedAt) : 0;
        const isStale = !lastMs || (nowMs - lastMs > this.toolStaleMs);
        return {
            ...rec,
            isStale,
            requiresRecheck: isStale || rec.successRate < 0.65
        };
    }

    getAllToolProfiles() {
        const tools = this._readTools();
        const now = Date.now();
        const out = {};
        for (const k of Object.keys(tools)) {
            out[k] = this.getToolProfile(k, now);
        }
        return out;
    }

    // =========================================================================
    // 6. MEMORY RELATIONSHIP GRAPH & ASSOCIATIVE CONTEXT RETRIEVAL
    // =========================================================================
    _readGraph() {
        const g = readJsonSafe(this.graphPath, { nodes: {}, edges: [] });
        if (!g.nodes || typeof g.nodes !== 'object') g.nodes = {};
        if (!Array.isArray(g.edges)) g.edges = [];
        return g;
    }

    _writeGraph(g) {
        // Bounded edge pruning retaining strongest links
        if (g.edges.length > 2500) {
            g.edges.sort((a, b) => (b.weight || 0) - (a.weight || 0));
            g.edges = g.edges.slice(0, 2000);
        }
        atomicWriteJson(this.graphPath, { updatedAt: new Date().toISOString(), nodes: g.nodes, edges: g.edges });
    }

    _addGraphEdge(fromId, toId, relation = 'RELATED_TO', weight = 0.7) {
        if (!fromId || !toId || fromId === toId) return;
        const g = this._readGraph();
        if (!g.nodes[fromId]) g.nodes[fromId] = { id: fromId, type: fromId.split(':')[0] || 'node' };
        if (!g.nodes[toId]) g.nodes[toId] = { id: toId, type: toId.split(':')[0] || 'node' };

        const existing = g.edges.find(e => e.from === fromId && e.to === toId && e.relation === relation);
        if (existing) {
            existing.weight = Math.round(Math.min(1.0, existing.weight * 0.6 + weight * 0.5) * 1000) / 1000;
            existing.count = (existing.count || 1) + 1;
            existing.updatedAt = new Date().toISOString();
        } else {
            g.edges.push({ from: fromId, to: toId, relation, weight, count: 1, updatedAt: new Date().toISOString() });
        }
        this._writeGraph(g);
    }

    _linkEpisodeInGraph(ep) {
        const g = this._readGraph();
        const epNode = `ep:${ep.episodeId}`;
        const domNode = `domain:${ep.domain}`;
        g.nodes[epNode] = { id: epNode, type: 'episode', domain: ep.domain, verified: ep.verified };
        g.nodes[domNode] = { id: domNode, type: 'domain' };

        const addOrBump = (from, to, relation, weight) => {
            if (!g.nodes[to]) g.nodes[to] = { id: to, type: to.split(':')[0] };
            const ex = g.edges.find(e => e.from === from && e.to === to && e.relation === relation);
            if (ex) {
                ex.weight = Math.min(1, Math.round((ex.weight * 0.7 + weight * 0.4) * 1000) / 1000);
                ex.count = (ex.count || 1) + 1;
            } else {
                g.edges.push({ from, to, relation, weight, count: 1, updatedAt: new Date().toISOString() });
            }
        };

        addOrBump(epNode, domNode, 'IN_DOMAIN', ep.verified ? 0.95 : 0.6);
        if (ep.strategyUsed) addOrBump(epNode, `strategy:${ep.strategyUsed}`, ep.verified ? 'PROVED_STRATEGY' : 'TRIED_STRATEGY', ep.verified ? 0.9 : 0.5);
        for (const t of (ep.toolsUsed || [])) {
            addOrBump(epNode, `tool:${String(t).toUpperCase()}`, 'USED_TOOL', ep.outcome?.success ? 0.85 : 0.45);
        }
        for (const err of (ep.errors || [])) {
            const errSlug = String(err).toLowerCase().slice(0, 48).replace(/[^a-z0-9]+/g, '_');
            if (errSlug) addOrBump(epNode, `err:${errSlug}`, 'ENCOUNTERED_ERROR', 0.8);
        }
        this._writeGraph(g);
    }

    _linkSemanticInGraph(entry) {
        this._addGraphEdge(`sem:${entry.id}`, `domain:${entry.domain}`, 'IN_DOMAIN', entry.confidence || 0.7);
        this._addGraphEdge(`sem:${entry.id}`, `concept:${entry.concept}`, 'ABOUT_CONCEPT', 0.9);
    }

    _linkProceduralInGraph(proc) {
        this._addGraphEdge(`proc:${proc.strategyId}`, `domain:${proc.domain}`, 'APPLIES_TO', proc.wilsonScore || 0.6);
        for (const t of (proc.recommendedTools || [])) {
            this._addGraphEdge(`proc:${proc.strategyId}`, `tool:${String(t).toUpperCase()}`, 'USES_TOOL', 0.85);
        }
    }

    /**
     * Multi-layer Associative Retrieval across Episodic + Semantic + Procedural + Tool + Relationship Graph + Read-only Experiences.
     */
    retrieveContextForTask(query, options = {}) {
        const queryTokens = tokenizeNormalized(query);
        const targetDomain = String(options.domain || 'general').toLowerCase();
        const limit = Number(options.limit || 5);
        const includeUnverifiedHypotheses = Boolean(options.includeHypotheses);

        // 1. Score Episodic Memory
        const episodes = this._readEpisodes().filter(e => !e.quarantined);
        const graph = this._readGraph();
        const graphNeighbors = new Set();
        const domKey = `domain:${targetDomain}`;
        for (const edge of graph.edges) {
            if (edge.from === domKey || edge.to === domKey) {
                graphNeighbors.add(edge.from);
                graphNeighbors.add(edge.to);
            }
        }

        const scoredEpisodes = episodes.map(ep => {
            const epToks = ep.tokens || tokenizeNormalized(`${ep.goal} ${ep.lesson}`);
            const sim = jaccardAndCosineSimilarity(queryTokens, epToks);
            const domainBonus = ep.domain === targetDomain ? 0.15 : 0;
            const graphBonus = graphNeighbors.has(`ep:${ep.episodeId}`) ? 0.10 : 0;
            const epistemicMult = ep.epistemicState === EPISTEMIC_STATES.VERIFIED ? 1.25 : (ep.epistemicState === EPISTEMIC_STATES.OBSERVED ? 1.0 : 0.75);
            const decay = Number(ep.decayWeight ?? 1.0);
            const score = (sim * 0.65 + domainBonus + graphBonus + (ep.importanceScore || 0.5) * 0.1) * epistemicMult * decay;
            return { ...ep, relevanceScore: Math.round(score * 1000) / 1000 };
        }).filter(e => e.relevanceScore >= 0.15 || e.domain === targetDomain)
            .sort((a, b) => b.relevanceScore - a.relevanceScore)
            .slice(0, limit);

        // 2. Score Read-only legacy experiences.json cleanly (never returns blind slice(-5)!)
        const legacyRaw = this.getLegacyExperiencesReadOnly();
        const scoredLegacy = legacyRaw.map(exp => {
            const txt = `${exp.task || ''} ${exp.problem || ''} ${exp.takeaway || ''} ${(exp.tags || []).join(' ')}`;
            const sim = jaccardAndCosineSimilarity(queryTokens, tokenizeNormalized(txt));
            const qualFactor = Math.min(1, Number(exp.qualityScore || 70) / 100);
            return {
                source: 'legacy_experiences',
                task: exp.task || '',
                problem: exp.problem || '',
                solution: exp.solution || '',
                takeaway: exp.takeaway || '',
                tags: exp.tags || [],
                relevanceScore: Math.round((sim * 0.8 + qualFactor * 0.2) * 1000) / 1000
            };
        }).filter(x => x.relevanceScore >= 0.25)
            .sort((a, b) => b.relevanceScore - a.relevanceScore)
            .slice(0, Math.min(4, limit));

        // 3. Retrieve verified Semantic Knowledge (excluding quarantined/superseded unless requested)
        const semanticEntries = this._readSemantic()
            .filter(s => !s.quarantined && !s.supersededBy && (includeUnverifiedHypotheses || s.epistemicState !== EPISTEMIC_STATES.HYPOTHESIS))
            .map(s => {
                const sim = jaccardAndCosineSimilarity(queryTokens, s.tokens || tokenizeNormalized(`${s.concept} ${s.statement}`));
                const domBoost = s.domain === targetDomain ? 0.15 : 0;
                const verMult = s.verified ? 1.3 : 0.9;
                return { ...s, relevanceScore: Math.round(((sim + domBoost) * verMult * (s.decayWeight ?? 1)) * 1000) / 1000 };
            })
            .filter(s => s.relevanceScore >= 0.18)
            .sort((a, b) => b.relevanceScore - a.relevanceScore)
            .slice(0, limit);

        // 4. Retrieve Procedural Strategies (verified preferred, flagging avoidWhen caveats)
        const procedural = this._readProcedural()
            .map(p => {
                const sim = jaccardAndCosineSimilarity(queryTokens, p.tokens || tokenizeNormalized(`${p.name} ${p.domain} ${p.featureSignature}`));
                const domBoost = p.domain === targetDomain ? 0.2 : 0;
                return {
                    ...p,
                    relevanceScore: Math.round(((sim + domBoost) * (0.5 + 0.5 * (p.wilsonScore || 0))) * 1000) / 1000
                };
            })
            .filter(p => p.relevanceScore >= 0.15 || p.domain === targetDomain)
            .sort((a, b) => b.relevanceScore - a.relevanceScore)
            .slice(0, 3);

        // 5. Relevant Tool Health Profiles
        const tools = this.getAllToolProfiles();

        return {
            episodes: scoredEpisodes,
            legacyExperiences: scoredLegacy,
            semanticKnowledge: semanticEntries,
            proceduralStrategies: procedural,
            toolProfiles: tools,
            graphStats: {
                nodesCount: Object.keys(graph.nodes).length,
                edgesCount: graph.edges.length
            }
        };
    }

    getSummaryStats() {
        const episodes = this._readEpisodes();
        const semantic = this._readSemantic();
        const procedural = this._readProcedural();
        const tools = this._readTools();
        const graph = this._readGraph();
        return {
            activeWorkingSessions: this.workingSessions.size,
            episodicCount: episodes.length,
            verifiedEpisodes: episodes.filter(e => e.verified).length,
            semanticCount: semantic.length,
            verifiedSemanticCount: semantic.filter(s => s.verified).length,
            contradictingSemanticCount: semantic.filter(s => (s.contradictoryTo || []).length > 0).length,
            proceduralCount: procedural.length,
            verifiedProceduralCount: procedural.filter(p => p.verified).length,
            toolProfilesCount: Object.keys(tools).length,
            graphNodes: Object.keys(graph.nodes).length,
            graphEdges: graph.edges.length,
            legacyExperiencesCount: this.getLegacyExperiencesReadOnly().length
        };
    }
}

module.exports = {
    UnifiedMemorySystem,
    EPISTEMIC_STATES,
    tokenizeNormalized,
    jaccardAndCosineSimilarity
};
