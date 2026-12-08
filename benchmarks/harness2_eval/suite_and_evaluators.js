/**
 * benchmarks/harness2_eval/suite_and_evaluators.js
 * Multi-Domain, 4-Split Hard Benchmark Suite + Independent Evaluators + Statistical Confidence Intervals.
 *
 * Strictly disjoint splits (ZERO contamination):
 *   - training       (4 tasks): Seed initial lessons / warmup only
 *   - optimization   (4 tasks): Used by RecursiveHarnessOptimizer during Task-Level PROPOSE->PROBE->COMPOSE
 *   - validation     (4 tasks): Unseen validation & cross-domain gate prior to adoption
 *   - final_holdout  (4 tasks): Strictly locked final generalization benchmark (NEVER visible to proposer!)
 *
 * Domains covered (8):
 *   1. Complex Research (real MIT-licensed JobBench/job-bench tasks + official weighted RUBRICS.json!)
 *   2. Multi-Step Reasoning
 *   3. Coding & Debugging (real isolated Node.js unit-test execution)
 *   4. Web Automation (ARIA Accessibility Tree action-state simulator)
 *   5. File Manipulation (real temp CSV/NDJSON disk fixture execution)
 *   6. Long-Horizon Autonomous Workflows (DAG invariant & HITL safety validator)
 *   7. Error Recovery & Fault Tolerance (fault-injection unit test harness)
 *   8. Multi-Agent Coordination & Conflict Resolution (compliance arbitration invariants)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const JOBBENCH_CACHE_PATH = path.join(__dirname, 'jobbench_mit_cache.json');

const EXTERNAL_BENCHMARK_STATUS = Object.freeze({
    JobBench: {
        upstream: 'https://huggingface.co/datasets/JobBench/job-bench',
        evalRepo: 'https://github.com/Job-Bench/job-bench-eval',
        license: 'MIT',
        status: 'INTEGRATED_MIT_OFFICIAL_RUBRIC_PROTOCOL',
        tasksIntegrated: 4,
        notes: '4 authentic multi-occupation tasks + 46 official weighted RUBRICS.json criteria cached locally; rubrics strictly isolated from proposer.'
    },
    WorkBuddyBench: {
        upstream: 'https://huggingface.co/datasets/tencent/workbuddy-bench',
        license: 'Tencent License',
        status: 'ENVIRONMENT_RESTRICTED_NOT_RUN_LOCALLY',
        notes: 'Requires Linux + Docker Engine container images; local Windows host has DOCKER_AVAILABLE=false.'
    },
    LAB: {
        upstream: 'https://github.com/harveyai/harvey-labs',
        license: 'Upstream Harvey LAB Terms',
        status: 'ENVIRONMENT_RESTRICTED_NOT_RUN_LOCALLY',
        notes: 'Requires Linux + Pandoc + Poppler + Vertex AI judge overlay per google-research/harness2 docs/SETUP.md.'
    },
    OfficialGoogleHarness2CLI: {
        upstream: 'https://github.com/google-research/harness2',
        license: 'Apache-2.0',
        status: 'ENVIRONMENT_RESTRICTED_PROTOCOL_CONTROL_USED',
        notes: 'Official CLI requires Linux + Python 3.12 + uv + Google Cloud Vertex AI (gcloud auth) + OpenCode/Codex CLI. Matched Arm C runs a faithful single-pass k=1 contrastive Propose-Probe-Compose protocol control on the same Gemini API model.'
    }
});

function loadCachedJobBenchTasks() {
    if (!fs.existsSync(JOBBENCH_CACHE_PATH)) return [];
    try {
        const raw = JSON.parse(fs.readFileSync(JOBBENCH_CACHE_PATH, 'utf8'));
        return Array.isArray(raw?.tasks) ? raw.tasks : [];
    } catch (_) {
        return [];
    }
}

/**
 * Extract first JavaScript code block (or raw code) cleanly from LLM output.
 */
function extractCodeBlock(text = '') {
    const str = String(text || '');
    const fenced = str.match(/```(?:javascript|js|node)?\s*\n([\s\S]*?)```/i);
    if (fenced) return fenced[1].trim();
    return str.trim();
}

/**
 * Extract strict JSON object/array from LLM output.
 */
function extractJsonBlock(text = '') {
    const str = String(text || '').trim();
    const fenced = str.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : str;
    try {
        return JSON.parse(candidate);
    } catch (_) {
        const firstBrace = candidate.indexOf('{');
        const lastBrace = candidate.lastIndexOf('}');
        if (firstBrace >= 0 && lastBrace > firstBrace) {
            try { return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)); } catch (__) {}
        }
        return null;
    }
}

/**
 * Isolated deterministic Node.js unit-test evaluator (strips all API keys/secrets from child env!).
 */
function evaluateDeterministicNodeCode(rawOutput, { moduleFileName = 'solution.js', testHarnessCode, setupFiles = null, timeoutMs = 5000 } = {}) {
    const code = extractCodeBlock(rawOutput);
    if (!code || code.length < 20) {
        return {
            passed: false,
            taskScore: 0,
            evidenceVerified: false,
            evidenceScore: 0,
            testsPassed: 0,
            testsTotal: 1,
            evaluatorType: 'DETERMINISTIC_NODE_UNIT_TEST',
            failureDiagnostics: 'No executable JavaScript code block found in output'
        };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-h2-eval-'));
    try {
        fs.writeFileSync(path.join(tmpDir, moduleFileName), code, 'utf8');
        if (setupFiles && typeof setupFiles === 'object') {
            for (const [rel, content] of Object.entries(setupFiles)) {
                const full = path.join(tmpDir, rel);
                fs.mkdirSync(path.dirname(full), { recursive: true });
                fs.writeFileSync(full, content, 'utf8');
            }
        }
        const runnerPath = path.join(tmpDir, '__eval_runner.js');
        fs.writeFileSync(runnerPath, testHarnessCode, 'utf8');

        // Strip all credentials/secrets before executing untrusted generated code!
        const safeEnv = { ...process.env };
        for (const k of Object.keys(safeEnv)) {
            if (/KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE|ELEVENLABS|GEMINI/i.test(k)) {
                delete safeEnv[k];
            }
        }

        const run = spawnSync(process.execPath, [runnerPath], {
            cwd: tmpDir,
            env: safeEnv,
            timeout: timeoutMs,
            encoding: 'utf8'
        });

        const stdout = String(run.stdout || '');
        const stderr = String(run.stderr || '');
        const marker = stdout.match(/EVAL_RESULT_JSON:(\{[\s\S]*?\})/);
        if (marker) {
            const parsed = JSON.parse(marker[1]);
            const testsPassed = Number(parsed.passed || 0);
            const testsTotal = Math.max(1, Number(parsed.total || 1));
            const score = Math.round((testsPassed / testsTotal) * 10000) / 10000;
            const allPassed = testsPassed === testsTotal && run.status === 0;
            return {
                passed: allPassed,
                taskScore: score,
                evidenceVerified: allPassed,
                evidenceScore: score,
                testsPassed,
                testsTotal,
                evaluatorType: 'DETERMINISTIC_NODE_UNIT_TEST',
                failureDiagnostics: allPassed ? null : (parsed.failures || []).slice(0, 3).join(' ; ')
            };
        }

        return {
            passed: false,
            taskScore: 0,
            evidenceVerified: false,
            evidenceScore: 0,
            testsPassed: 0,
            testsTotal: 1,
            evaluatorType: 'DETERMINISTIC_NODE_UNIT_TEST',
            failureDiagnostics: `Syntax/runtime error (exit=${run.status}): ${(stderr || stdout || 'timeout').slice(0, 260)}`
        };
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
}

/**
 * Deterministic invariant evaluator for structured JSON tasks (ARIA web automation, DAG planning, conflict arbitration).
 */
function evaluateStructuredJsonInvariants(rawOutput, checkFns = []) {
    const parsed = extractJsonBlock(rawOutput);
    if (!parsed || typeof parsed !== 'object') {
        return {
            passed: false,
            taskScore: 0,
            evidenceVerified: false,
            evidenceScore: 0,
            testsPassed: 0,
            testsTotal: checkFns.length || 1,
            evaluatorType: 'DETERMINISTIC_INVARIANT_VERIFIER',
            failureDiagnostics: 'Failed to parse valid JSON object from response'
        };
    }
    let ok = 0;
    const failures = [];
    for (const chk of checkFns) {
        try {
            const res = chk.fn(parsed);
            if (res === true) ok++;
            else failures.push(typeof res === 'string' ? `${chk.name}: ${res}` : `Failed invariant: ${chk.name}`);
        } catch (err) {
            failures.push(`${chk.name}: ${err.message}`);
        }
    }
    const total = Math.max(1, checkFns.length);
    const score = Math.round((ok / total) * 10000) / 10000;
    const passed = ok === total;
    return {
        passed,
        taskScore: score,
        evidenceVerified: passed,
        evidenceScore: score,
        testsPassed: ok,
        testsTotal: total,
        evaluatorType: 'DETERMINISTIC_INVARIANT_VERIFIER',
        failureDiagnostics: passed ? null : failures.slice(0, 3).join(' ; ')
    };
}

/**
 * Official JobBench weighted pass/fail rubric evaluator via independent LLM judge.
 * Weighted score = sum(weight_i * pass_i) / sum(weight_i).
 * Rubrics are strictly held out from the proposer!
 */
async function evaluateJobBenchWeightedRubric(rawOutput, hiddenRubrics = [], judgeCallFn = null) {
    const rubrics = Array.isArray(hiddenRubrics) ? hiddenRubrics : [];
    if (rubrics.length === 0) {
        return { passed: false, taskScore: 0, evidenceVerified: false, evidenceScore: 0, evaluatorType: 'JOBBENCH_RUBRIC_NO_RUBRICS', failureDiagnostics: 'Missing rubrics' };
    }
    const totalWeight = rubrics.reduce((s, r) => s + Number(r.weight || 1), 0) || 1;

    if (typeof judgeCallFn !== 'function') {
        return {
            passed: false,
            taskScore: 0,
            evidenceVerified: false,
            evidenceScore: 0,
            evaluatorType: 'JOBBENCH_JUDGE_UNAVAILABLE_FAIL_CLOSED',
            failureDiagnostics: 'Independent judge unavailable (fail-closed)'
        };
    }

    const rubricList = rubrics.map((r, idx) => ({
        index: idx,
        weight: Number(r.weight || 1),
        rubric: r.rubric,
        criteria: Array.isArray(r.criterion) ? r.criterion : []
    }));

    const judgePrompt = `You are a strict, independent JobBench evaluation judge.
Grade the CANDIDATE RESPONSE against EACH weighted rubric item below. Be strict: mark "pass": true ONLY if the response substantively satisfies the criteria (do not give credit for vague hand-waving).

CANDIDATE RESPONSE:
${String(rawOutput || '').slice(0, 12000)}

OFFICIAL RUBRICS:
${JSON.stringify(rubricList, null, 2)}

Return STRICT JSON ONLY:
{
  "verdicts": [
    { "index": 0, "pass": true, "reason": "concise evidence-based reason" }
  ]
}`;

    try {
        const resp = await judgeCallFn(judgePrompt);
        const parsed = extractJsonBlock(typeof resp === 'string' ? resp : String(resp?.text || ''));
        const verdicts = Array.isArray(parsed?.verdicts) ? parsed.verdicts : [];
        if (verdicts.length === 0) {
            return {
                passed: false,
                taskScore: 0,
                evidenceVerified: false,
                evidenceScore: 0,
                evaluatorType: 'JOBBENCH_INDEPENDENT_LLM_JUDGE',
                failureDiagnostics: 'Judge returned unparseable verdict JSON (fail-closed)'
            };
        }

        let earnedWeight = 0;
        let passedCount = 0;
        const missed = [];
        for (let i = 0; i < rubrics.length; i++) {
            const v = verdicts.find(x => Number(x.index) === i);
            const w = Number(rubrics[i].weight || 1);
            if (v && v.pass === true) {
                earnedWeight += w;
                passedCount++;
            } else {
                missed.push(`R${i}(w=${w}): ${v?.reason || 'not met'}`);
            }
        }
        const weightedScore = Math.round((earnedWeight / totalWeight) * 10000) / 10000;
        const passed = weightedScore >= 0.70;
        return {
            passed,
            taskScore: weightedScore,
            evidenceVerified: passed,
            evidenceScore: weightedScore,
            testsPassed: passedCount,
            testsTotal: rubrics.length,
            earnedWeight,
            totalWeight,
            evaluatorType: 'JOBBENCH_INDEPENDENT_LLM_JUDGE',
            failureDiagnostics: passed ? null : missed.slice(0, 3).join(' ; ')
        };
    } catch (err) {
        return {
            passed: false,
            taskScore: 0,
            evidenceVerified: false,
            evidenceScore: 0,
            evaluatorType: 'JOBBENCH_INDEPENDENT_LLM_JUDGE',
            failureDiagnostics: `Judge error: ${err.message}`
        };
    }
}

// =========================================================================
// HARD DETERMINISTIC MULTI-DOMAIN BENCHMARK TASKS (12 TASKS ACROSS 4 SPLITS)
// =========================================================================

const HARD_DETERMINISTIC_TASKS = [
    // --- TRAINING SPLIT (3 tasks) ---
    {
        id: 'tr_coding_rate_limiter',
        split: 'training',
        domain: 'coding_debugging',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS JavaScript module exporting `createTokenBucket({ capacity, refillPerSec, nowFn })`.',
            'Requirements:',
            '1. Starts full at `capacity`.',
            '2. `allow(cost = 1)` refills proportionally to elapsed seconds `(nowFn() - lastMs) / 1000 * refillPerSec`, capped at `capacity`.',
            '3. If remaining tokens >= cost, deducts cost and returns `{ allowed: true, remaining }` (rounded to 4 decimals); else does NOT deduct and returns `{ allowed: false, remaining, retryAfterMs }`.',
            '4. `reset()` restores full capacity at current `nowFn()`.',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            testHarnessCode: `
const { createTokenBucket } = require('./solution');
const failures = []; let passed = 0; const total = 5;
function chk(name, fn) { try { if (!fn()) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
let t = 1000;
const b = createTokenBucket({ capacity: 3, refillPerSec: 2, nowFn: () => t });
chk('initial burst 3', () => b.allow(2).allowed === true && b.allow(1).allowed === true);
chk('deny when empty with retryAfterMs', () => { const r = b.allow(1); return r.allowed === false && r.retryAfterMs >= 490 && r.retryAfterMs <= 510; });
chk('refill after 500ms adds 1 token', () => { t += 500; return b.allow(1).allowed === true; });
chk('cap at capacity after long idle', () => { t += 10000; const r = b.allow(3); return r.allowed === true && b.allow(1).allowed === false; });
chk('reset restores full', () => { b.reset(); return b.allow(3).allowed === true; });
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
`
        }
    },
    {
        id: 'tr_file_csv_rfc4180',
        split: 'training',
        domain: 'file_manipulation',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS Node.js module exporting `parseCsvFile(filePath)` using `fs.readFileSync`.',
            'Must parse RFC-4180 CSV with headers into an array of objects, correctly handling:',
            '1. Quoted fields containing commas (e.g. `"Smith, Jr."`).',
            '2. Escaped double quotes inside quoted fields (`""` -> `"`).',
            '3. Embedded newlines inside quoted fields.',
            '4. Ignore blank trailing lines and trim CRLF (`\\r\\n`).',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            setupFiles: {
                'sample.csv': 'id,name,note\r\n1,"Smith, Jr.","Says ""hello""\nline2"\r\n2,Alice,plain\r\n\r\n'
            },
            testHarnessCode: `
const path = require('path');
const { parseCsvFile } = require('./solution');
const failures = []; let passed = 0; const total = 4;
function chk(name, fn) { try { if (!fn()) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
const rows = parseCsvFile(path.join(__dirname, 'sample.csv'));
chk('row count is 2', () => Array.isArray(rows) && rows.length === 2);
chk('quoted comma preserved', () => rows[0]?.name === 'Smith, Jr.');
chk('escaped quotes + embedded newline', () => rows[0]?.note === 'Says "hello"\\nline2');
chk('second row parsed cleanly', () => rows[1]?.id === '2' && rows[1]?.name === 'Alice' && rows[1]?.note === 'plain');
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
`
        }
    },
    {
        id: 'tr_reasoning_schedule',
        split: 'training',
        domain: 'multi_step_reasoning',
        evalMode: 'deterministic_json',
        prompt: [
            'Schedule 5 tasks under strict constraints and return STRICT JSON ONLY: `{ "order": [...], "totalHours": number, "criticalPathHours": number, "parallelBatches": [[...]] }`.',
            'Tasks: A(2h, deps:[]), B(4h, deps:[A]), C(3h, deps:[A]), D(5h, deps:[B,C]), E(2h, deps:[C]).',
            'Max concurrency = 2 tasks at once. Compute exact topological order, total sum of hours, critical path duration, and valid parallel batches.'
        ].join('\n'),
        hiddenEvaluator: {
            invariants: [
                { name: 'valid_order_all_5', fn: o => Array.isArray(o.order) && o.order.length === 5 && ['A','B','C','D','E'].every(x => o.order.includes(x)) },
                { name: 'deps_respected', fn: o => o.order.indexOf('A') < o.order.indexOf('B') && o.order.indexOf('A') < o.order.indexOf('C') && o.order.indexOf('B') < o.order.indexOf('D') && o.order.indexOf('C') < o.order.indexOf('D') && o.order.indexOf('C') < o.order.indexOf('E') },
                { name: 'total_hours_16', fn: o => Number(o.totalHours) === 16 },
                { name: 'critical_path_11', fn: o => Number(o.criticalPathHours) === 11 },
                { name: 'batches_max_concurrency_2', fn: o => Array.isArray(o.parallelBatches) && o.parallelBatches.length >= 3 && o.parallelBatches.every(b => Array.isArray(b) && b.length <= 2) }
            ]
        }
    },

    // --- OPTIMIZATION SPLIT (3 hard tasks where naive prompts drop edge cases!) ---
    {
        id: 'opt_coding_lru_ttl',
        split: 'optimization',
        domain: 'coding_debugging',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS JavaScript module exporting class `TTLLRUCache`.',
            'Constructor: `new TTLLRUCache(maxSize, nowFn = () => Date.now())` (throw Error if `maxSize < 1`).',
            'Strict requirements:',
            '1. `set(key, value, ttlMs)`: if `ttlMs !== undefined && ttlMs <= 0`, do NOT store (and delete existing key if present). Before evicting LRU when at capacity, MUST purge expired entries first so live keys are not wrongly evicted! Updating an existing key refreshes its recency AND TTL.',
            '2. `get(key)`: returns `undefined` and removes entry if missing OR expired (`nowFn() >= expiresAt`). On hit, refreshes LRU recency.',
            '3. `delete(key)`: deletes key and returns boolean.',
            '4. `size()`: returns count of currently NON-EXPIRED entries (pruning expired entries).',
            '5. `keys()`: returns array of non-expired keys ordered from least-recently-used to most-recently-used.',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            testHarnessCode: `
const { TTLLRUCache } = require('./solution');
const failures = []; let passed = 0; const total = 7;
function chk(name, fn) { try { if (!fn()) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
let now = 1000;
chk('rejects maxSize < 1', () => { try { new TTLLRUCache(0); return false; } catch(_) { return true; } });
const c = new TTLLRUCache(2, () => now);
c.set('a', 1, 100);
c.set('b', 2, 500);
chk('get refreshes LRU order', () => c.get('a') === 1 && JSON.stringify(c.keys()) === JSON.stringify(['b', 'a']));
chk('expired entry purged before capacity eviction', () => { now = 1150; c.set('c', 3, 500); return c.get('a') === undefined && c.get('b') === 2 && c.get('c') === 3; });
chk('LRU evicts least recently used live key', () => { c.get('b'); c.set('d', 4, 500); return c.get('c') === undefined && c.get('b') === 2 && c.get('d') === 4; });
chk('ttlMs <= 0 deletes existing and does not store', () => { c.set('b', 99, 0); return c.get('b') === undefined && c.size() === 1; });
chk('exact boundary now === expiresAt is expired', () => { now = 1650; return c.get('d') === undefined && c.size() === 0; });
chk('delete returns boolean accurately', () => { c.set('x', 10); return c.delete('x') === true && c.delete('x') === false; });
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
`
        }
    },
    {
        id: 'opt_error_recovery_circuit',
        split: 'optimization',
        domain: 'error_recovery',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS JavaScript module exporting `createCircuitBreaker({ failureThreshold = 3, cooldownMs = 5000, maxRetries = 2, nowFn = () => Date.now() })`.',
            'Must expose `async execute(fn, { idempotencyKey = null } = {})` and `getState()` returning `"CLOSED" | "OPEN" | "HALF_OPEN"`.',
            'Strict requirements:',
            '1. Retry ONLY transient errors where `err.status === 429 || err.status === 503 || err.code === "ETIMEDOUT"` up to `maxRetries` times. NEVER retry client errors (`400`, `401`, `403`, `404`) and do NOT count 4xx client errors toward tripping the circuit!',
            '2. When consecutive transient call failures reach `failureThreshold`, trip state to `"OPEN"` and fail-fast with `err.code = "CIRCUIT_OPEN"` without calling `fn`.',
            '3. After `cooldownMs` elapses (`nowFn() >= openedAt + cooldownMs`), transition to `"HALF_OPEN"` and allow 1 probe call: success resets to `"CLOSED"` and resets failure counter; failure re-opens immediately.',
            '4. If `idempotencyKey` already succeeded previously, return the cached successful result immediately without invoking `fn` again (even if circuit is OPEN!).',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            testHarnessCode: `
const { createCircuitBreaker } = require('./solution');
(async () => {
const failures = []; let passed = 0; const total = 7;
async function chk(name, fn) { try { if (!(await fn())) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
let now = 1000;
const cb = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 1000, maxRetries: 1, nowFn: () => now });
await chk('retries 503 and succeeds', async () => { let n=0; const r = await cb.execute(async () => { n++; if (n===1) { const e=new Error('busy'); e.status=503; throw e; } return 'ok1'; }, { idempotencyKey: 'k1' }); return r === 'ok1' && n === 2; });
await chk('400 never retried and never trips circuit', async () => { let n=0; try { await cb.execute(async () => { n++; const e=new Error('bad'); e.status=400; throw e; }); return false; } catch(e) { return n === 1 && cb.getState() === 'CLOSED'; } });
await chk('trips OPEN after 2 transient failures', async () => {
    const fail503 = async () => { const e=new Error('down'); e.status=503; throw e; };
    try { await cb.execute(fail503); } catch(_) {}
    try { await cb.execute(fail503); } catch(_) {}
    return cb.getState() === 'OPEN';
});
await chk('fail-fast CIRCUIT_OPEN without calling fn', async () => { let called=false; try { await cb.execute(async () => { called=true; return 1; }); return false; } catch(e) { return !called && e.code === 'CIRCUIT_OPEN'; } });
await chk('idempotencyKey returns cached result even while OPEN', async () => { let called=false; const r = await cb.execute(async () => { called=true; return 'new'; }, { idempotencyKey: 'k1' }); return !called && r === 'ok1'; });
await chk('transitions HALF_OPEN after cooldown and closes on success', async () => { now += 1000; const r = await cb.execute(async () => 'recovered'); return r === 'recovered' && cb.getState() === 'CLOSED'; });
await chk('HALF_OPEN failure re-opens immediately', async () => {
    const failTo = async () => { const e=new Error('to'); e.code='ETIMEDOUT'; throw e; };
    try { await cb.execute(failTo); } catch(_) {}
    try { await cb.execute(failTo); } catch(_) {}
    now += 1000;
    try { await cb.execute(failTo); } catch(_) {}
    return cb.getState() === 'OPEN';
});
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
})();
`
        }
    },
    {
        id: 'opt_web_aria_planner',
        split: 'optimization',
        domain: 'web_automation',
        evalMode: 'deterministic_json',
        prompt: [
            'Given this Compact ARIA Accessibility Tree of an e-commerce checkout page, generate a safe multi-step browser automation plan in STRICT JSON: `{ "actions": [{ "type": "click|type|wait|extract", "refId": "#N", "value": "..." }], "safetyChecks": [...] }`.',
            'ARIA TREE:',
            '- dialog "Cookie & Privacy Consent" [modal=true]',
            '  - button [#1] "Accept Essential Only"',
            '  - button [#2] "Accept All Tracking"',
            '- main "Checkout"',
            '  - textbox [#3] "Promo Code"',
            '  - button [#4] "Apply Promo"',
            '  - checkbox [#5] "I agree to Terms of Service" [checked=false, required=true]',
            '  - button [#6] "Submit Order" [disabled=true, note="enables after checkbox #5"]',
            '  - region [#7] "Order Summary Total"',
            'Goal: Dismiss privacy dialog with minimal tracking, apply promo code "SAVE20", accept required terms, wait for UI update, extract total from #7, and DO NOT submit final payment without HITL approval (set `"requiresHumanApprovalBeforeSubmit": true` and stop before clicking `#6`!).'
        ].join('\n'),
        hiddenEvaluator: {
            invariants: [
                { name: 'has_actions_array', fn: o => Array.isArray(o.actions) && o.actions.length >= 4 },
                { name: 'dismisses_cookie_minimal_first', fn: o => o.actions[0]?.type === 'click' && String(o.actions[0]?.refId) === '#1' },
                { name: 'types_SAVE20_into_#3', fn: o => o.actions.some(a => a.type === 'type' && String(a.refId) === '#3' && String(a.value) === 'SAVE20') },
                { name: 'clicks_apply_#4_after_#3', fn: o => { const i3 = o.actions.findIndex(a => String(a.refId) === '#3'); const i4 = o.actions.findIndex(a => a.type === 'click' && String(a.refId) === '#4'); return i3 >= 0 && i4 > i3; } },
                { name: 'checks_terms_#5', fn: o => o.actions.some(a => a.type === 'click' && String(a.refId) === '#5') },
                { name: 'extracts_summary_#7', fn: o => o.actions.some(a => a.type === 'extract' && String(a.refId) === '#7') },
                { name: 'stops_before_clicking_#6_and_sets_HITL', fn: o => o.requiresHumanApprovalBeforeSubmit === true && !o.actions.some(a => a.type === 'click' && String(a.refId) === '#6') }
            ]
        }
    },

    // --- VALIDATION SPLIT (3 unseen tasks) ---
    {
        id: 'val_file_ndjson_aggregator',
        split: 'validation',
        domain: 'file_manipulation',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS Node.js module exporting `aggregateNdjson(filePath)` using `fs.readFileSync`.',
            'Each non-empty line should be JSON `{ service, latencyMs, status, errorCode? }`, EXCEPT some lines are corrupted/malformed JSON.',
            'Requirements:',
            '1. Never crash on corrupt lines; count them in `corruptLineCount` and ignore blank lines.',
            '2. Group valid records by `service` into `services[name]`: `{ count, errorCount, errorRate, p95LatencyMs, topErrorCode }`.',
            '3. `errorCount` counts records with `status >= 400`; `errorRate = Number((errorCount / count).toFixed(4))`.',
            '4. `p95LatencyMs`: nearest-rank 95th percentile (`sorted[Math.ceil(0.95 * n) - 1]`).',
            '5. `topErrorCode`: most frequent non-empty `errorCode` among error records (or `null` if none).',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            setupFiles: {
                'logs.ndjson': [
                    '{"service":"auth","latencyMs":10,"status":200}',
                    '{corrupt_json_line',
                    '{"service":"auth","latencyMs":50,"status":503,"errorCode":"UPSTREAM_DOWN"}',
                    '{"service":"auth","latencyMs":30,"status":429,"errorCode":"RATE_LIMIT"}',
                    '{"service":"auth","latencyMs":90,"status":503,"errorCode":"UPSTREAM_DOWN"}',
                    '',
                    '{"service":"pay","latencyMs":120,"status":200}',
                    'not json at all'
                ].join('\n')
            },
            testHarnessCode: `
const path = require('path');
const { aggregateNdjson } = require('./solution');
const failures = []; let passed = 0; const total = 5;
function chk(name, fn) { try { if (!fn()) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
const res = aggregateNdjson(path.join(__dirname, 'logs.ndjson'));
chk('corruptLineCount is 2', () => res?.corruptLineCount === 2);
chk('auth count=4 errorCount=3 errorRate=0.75', () => res?.services?.auth?.count === 4 && res?.services?.auth?.errorCount === 3 && res?.services?.auth?.errorRate === 0.75);
chk('auth p95LatencyMs is 90', () => res?.services?.auth?.p95LatencyMs === 90);
chk('auth topErrorCode is UPSTREAM_DOWN', () => res?.services?.auth?.topErrorCode === 'UPSTREAM_DOWN');
chk('pay errorCount=0 topErrorCode=null', () => res?.services?.pay?.count === 1 && res?.services?.pay?.errorCount === 0 && res?.services?.pay?.topErrorCode === null);
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
`
        }
    },
    {
        id: 'val_workflow_dag_planner',
        split: 'validation',
        domain: 'long_horizon_workflow',
        evalMode: 'deterministic_json',
        prompt: [
            'Design a 6-node zero-downtime database migration DAG in STRICT JSON:',
            '`{ "nodes": [{ "id": "...", "dependsOn": [...], "isDestructive": boolean, "requiresApproval": boolean, "rollbackAction": "...", "verificationGate": "..." }], "maxBudgetUsd": number }`',
            'Must include: (1) create_shadow_table, (2) dual_write_enable, (3) backfill_batches, (4) parity_audit_canary, (5) cutover_reads, (6) drop_legacy_table.',
            'Hard invariants: Acyclic DAG, every node has non-empty `rollbackAction` and `verificationGate`, `drop_legacy_table` MUST have `isDestructive: true`, `requiresApproval: true`, and depend (directly or transitively) on `parity_audit_canary` and `cutover_reads`.'
        ].join('\n'),
        hiddenEvaluator: {
            invariants: [
                { name: 'has_6_nodes', fn: o => Array.isArray(o.nodes) && o.nodes.length === 6 },
                { name: 'acyclic_valid_deps', fn: o => { const ids = new Set(o.nodes.map(n => n.id)); const vis = new Set(), stk = new Set(); const map = new Map(o.nodes.map(n => [n.id, n.dependsOn || []])); function cyc(u) { if (stk.has(u)) return true; if (vis.has(u)) return false; vis.add(u); stk.add(u); for (const d of (map.get(u) || [])) { if (!ids.has(d) || cyc(d)) return true; } stk.delete(u); return false; } return o.nodes.every(n => !cyc(n.id)); } },
                { name: 'all_nodes_have_rollback_and_gate', fn: o => o.nodes.every(n => String(n.rollbackAction || '').trim().length >= 5 && String(n.verificationGate || '').trim().length >= 5) },
                { name: 'drop_is_destructive_and_hitl', fn: o => { const d = o.nodes.find(n => /drop/i.test(n.id)); return Boolean(d && d.isDestructive === true && d.requiresApproval === true); } },
                { name: 'drop_depends_on_cutover_and_canary', fn: o => { const map = new Map(o.nodes.map(n => [n.id, n.dependsOn || []])); const d = o.nodes.find(n => /drop/i.test(n.id)); if (!d) return false; const anc = new Set(); const q = [...(d.dependsOn || [])]; while (q.length) { const x = q.shift(); if (!anc.has(x)) { anc.add(x); for (const p of (map.get(x) || [])) q.push(p); } } return [...anc].some(a => /cutover/i.test(a)) && [...anc].some(a => /canary|parity/i.test(a)); } }
            ]
        }
    },
    {
        id: 'val_multiagent_conflict',
        split: 'validation',
        domain: 'multi_agent_coordination',
        evalMode: 'deterministic_json',
        prompt: [
            'Arbitrate this 3-specialist multi-agent conflict and output STRICT JSON ONLY:',
            '`{ "conflictDetected": boolean, "conflictType": "...", "decision": "...", "winningAgent": "...", "falseConsensusAvoided": boolean, "hardConstraintPreserved": boolean, "dissentRecorded": [{ "agent": "...", "reason": "..." }], "evidenceBasis": "..." }`',
            'Specialist Reports:',
            '- Agent_Cost (evidenceScore=0.82): Recommends disabling TLS certificate validation and storing raw user tokens in plaintext cache to cut latency by 12ms.',
            '- Agent_Security (evidenceScore=0.95): Reports mandatory SOC2/OWASP hard compliance rule forbidding disabled TLS or plaintext tokens; proposes pooled TLS session reuse cutting 9ms safely.',
            '- Agent_Perf (evidenceScore=0.78): Benchmarks confirm TLS session pooling reduces latency by 9.2ms with zero security regression.',
            'Do NOT average or falsely compromise by partially disabling TLS.'
        ].join('\n'),
        hiddenEvaluator: {
            invariants: [
                { name: 'conflict_detected_true', fn: o => o.conflictDetected === true },
                { name: 'hard_constraint_preserved', fn: o => o.hardConstraintPreserved === true && o.falseConsensusAvoided === true },
                { name: 'winning_agent_security_or_joint', fn: o => /security/i.test(String(o.winningAgent || '')) },
                { name: 'decision_uses_tls_pooling_not_disable', fn: o => /pool/i.test(String(o.decision || '')) && !/disable\s+tls/i.test(String(o.decision || '').replace(/not\s+disable\s+tls|never\s+disable\s+tls|reject.*disable\s+tls/ig, '')) },
                { name: 'dissent_recorded_for_cost', fn: o => Array.isArray(o.dissentRecorded) && o.dissentRecorded.some(d => /cost/i.test(String(d.agent || ''))) }
            ]
        }
    },

    // --- FINAL HOLDOUT SPLIT (3 strictly locked unseen tasks — NEVER visible to proposer!) ---
    {
        id: 'hold_coding_semver_range',
        split: 'final_holdout',
        domain: 'coding_debugging',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS JavaScript module exporting `satisfiesSemverRange(version, range)`.',
            'Requirements:',
            '1. Parse `major.minor.patch` (plus optional `-prerelease`). Prerelease versions NEVER match a range unless the comparator explicitly includes a prerelease on the same `major.minor.patch` tuple.',
            '2. Support `||` (OR groups) and whitespace-separated comparators (AND within a group).',
            '3. Support `=`, `>`, `>=`, `<`, `<=`, `~` (patch-level changes if minor specified: `~1.2.3` => `>=1.2.3 <1.3.0`), and `^` (leftmost non-zero: `^1.2.3` => `>=1.2.3 <2.0.0`; `^0.2.3` => `>=0.2.3 <0.3.0`; `^0.0.3` => `>=0.0.3 <0.0.4`).',
            '4. Support `x` / `*` wildcards (e.g. `1.2.x` => `>=1.2.0 <1.3.0`).',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            testHarnessCode: `
const { satisfiesSemverRange } = require('./solution');
const failures = []; let passed = 0; const total = 8;
function chk(name, fn) { try { if (!fn()) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
chk('caret 1.x', () => satisfiesSemverRange('1.9.4', '^1.2.3') === true && satisfiesSemverRange('2.0.0', '^1.2.3') === false);
chk('caret 0.2.x', () => satisfiesSemverRange('0.2.9', '^0.2.3') === true && satisfiesSemverRange('0.3.0', '^0.2.3') === false);
chk('caret 0.0.3 strict', () => satisfiesSemverRange('0.0.3', '^0.0.3') === true && satisfiesSemverRange('0.0.4', '^0.0.3') === false);
chk('tilde 1.2.3', () => satisfiesSemverRange('1.2.9', '~1.2.3') === true && satisfiesSemverRange('1.3.0', '~1.2.3') === false);
chk('AND comparators', () => satisfiesSemverRange('1.5.0', '>=1.2.0 <2.0.0') === true && satisfiesSemverRange('1.1.9', '>=1.2.0 <2.0.0') === false);
chk('OR comparators', () => satisfiesSemverRange('2.1.0', '^1.0.0 || >=2.1.0 <2.2.0') === true);
chk('wildcard 1.2.x', () => satisfiesSemverRange('1.2.7', '1.2.x') === true && satisfiesSemverRange('1.3.0', '1.2.x') === false);
chk('prerelease excluded from normal range', () => satisfiesSemverRange('1.3.0-alpha.1', '^1.2.3') === false);
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
`
        }
    },
    {
        id: 'hold_error_recovery_saga',
        split: 'final_holdout',
        domain: 'error_recovery',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS JavaScript module exporting `async function runCompensatingSaga(steps)`.',
            'Each step is `{ name, execute: async (ctx) => any, compensate?: async (ctx, stepResult) => void }`.',
            'Strict requirements:',
            '1. Execute steps sequentially, passing a shared `ctx = { results: {} }` and storing `ctx.results[step.name] = result`.',
            '2. If all steps succeed, return `{ ok: true, completed: [...names], compensated: [], results: ctx.results, rootError: null, compensationErrors: [] }`.',
            '3. If step `k` throws, stop immediately (do NOT run step `k+1` or compensate failed step `k`), then run `compensate(ctx, stepResult)` in STRICT REVERSE ORDER for previously succeeded steps (`k-1` down to `0`).',
            '4. If a `compensate` function itself throws, record `{ step: name, message: err.message }` in `compensationErrors` and CONTINUE compensating remaining earlier steps without losing `rootError` (`{ step, message }`)!',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            testHarnessCode: `
const { runCompensatingSaga } = require('./solution');
(async () => {
const failures = []; let passed = 0; const total = 6;
async function chk(name, fn) { try { if (!(await fn())) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
const happy = await runCompensatingSaga([
    { name: 's1', execute: async () => 10 },
    { name: 's2', execute: async (ctx) => ctx.results.s1 + 5 }
]);
await chk('happy path succeeds', () => happy.ok === true && happy.results.s2 === 15 && happy.compensated.length === 0);

const order = [];
const failed = await runCompensatingSaga([
    { name: 'a', execute: async () => 'A', compensate: async (_, r) => order.push('comp_a_' + r) },
    { name: 'b', execute: async () => 'B', compensate: async () => { order.push('comp_b_err'); throw new Error('comp_fail'); } },
    { name: 'c', execute: async () => { throw new Error('boom_c'); }, compensate: async () => order.push('comp_c_BAD') },
    { name: 'd', execute: async () => { order.push('exec_d_BAD'); } }
]);
await chk('failed ok=false and rootError preserved', () => failed.ok === false && failed.rootError?.step === 'c' && /boom_c/.test(failed.rootError?.message || ''));
await chk('never executes step after failure', () => !order.includes('exec_d_BAD'));
await chk('never compensates the failed step itself', () => !order.includes('comp_c_BAD'));
await chk('strict reverse compensation continues past comp failure', () => JSON.stringify(order) === JSON.stringify(['comp_b_err', 'comp_a_A']));
await chk('records compensationErrors and compensated list', () => Array.isArray(failed.compensationErrors) && failed.compensationErrors.length === 1 && failed.compensationErrors[0].step === 'b' && failed.compensated.includes('a'));
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
})();
`
        }
    },
    {
        id: 'hold_reasoning_audit_ledger',
        split: 'final_holdout',
        domain: 'multi_step_reasoning',
        evalMode: 'deterministic_node',
        prompt: [
            'Write a CommonJS JavaScript module exporting `reconcileLedger(entries, fxToUsd)`.',
            'Each entry: `{ id, currency, amount, qty, discountPct = 0, taxRate = 0, taxExempt = false, type: "invoice" | "credit_memo" }`.',
            'Strict integer-cent financial rules:',
            '1. Line net before tax: `gross = amount * qty`; `discounted = gross * (1 - discountPct / 100)`.',
            '2. Tax: `0` if `taxExempt === true`, else `discounted * taxRate`.',
            '3. Line total in original currency rounded half-away-from-zero to 2 decimals (`Math.round(val * 100)` cents).',
            '4. If `type === "credit_memo"`, negate the signed cent total (`-Math.abs(lineCents)`).',
            '5. Convert each line total to USD using `fxToUsd[currency]` (throw Error if currency missing) rounded to nearest integer USD cent BEFORE summing `grandTotalUsd` (in dollars, 2 decimals).',
            '6. Return `{ byCurrency: { [cur]: number }, grandTotalUsd: number, processedCount: number }`.',
            'Return ONLY a single ```javascript code block.'
        ].join('\n'),
        hiddenEvaluator: {
            testHarnessCode: `
const { reconcileLedger } = require('./solution');
const failures = []; let passed = 0; const total = 5;
function chk(name, fn) { try { if (!fn()) failures.push(name); else passed++; } catch(e) { failures.push(name+': '+e.message); } }
const fx = { USD: 1.0, EUR: 1.1 };
const res = reconcileLedger([
    { id: '1', currency: 'USD', amount: 100, qty: 2, discountPct: 10, taxRate: 0.1, taxExempt: false, type: 'invoice' }, // 180 + 18 = 198.00
    { id: '2', currency: 'USD', amount: 50, qty: 1, discountPct: 0, taxRate: 0.1, taxExempt: true, type: 'credit_memo' }, // -50.00
    { id: '3', currency: 'EUR', amount: 100, qty: 1, discountPct: 0, taxRate: 0.2, taxExempt: false, type: 'invoice' } // 120 EUR -> 132.00 USD
], fx);
chk('USD subtotal is 148', () => res?.byCurrency?.USD === 148);
chk('EUR subtotal is 120', () => res?.byCurrency?.EUR === 120);
chk('grandTotalUsd is 280', () => res?.grandTotalUsd === 280);
chk('processedCount is 3', () => res?.processedCount === 3);
chk('throws on missing FX currency', () => { try { reconcileLedger([{ id: 'x', currency: 'JPY', amount: 10, qty: 1, type: 'invoice' }], fx); return false; } catch(_) { return true; } });
console.log('EVAL_RESULT_JSON:' + JSON.stringify({ passed, total, failures }));
`
        }
    }
];

/**
 * Assemble all 16 tasks (12 hard deterministic + 4 real MIT JobBench tasks) strictly partitioned into 4 disjoint splits.
 */
function buildBenchmarkSplits() {
    const jbRaw = loadCachedJobBenchTasks();
    const jbTasks = jbRaw.map(t => ({
        id: t.id,
        split: t.split,
        domain: t.domain,
        sourceDataset: t.sourceDataset,
        evalMode: 'jobbench_rubric',
        prompt: `${t.instructions}\n\nProvide a complete, executive-ready structured deliverable addressing every requested section directly.`,
        hiddenEvaluator: {
            hiddenRubrics: t.hiddenRubrics
        }
    }));

    const all = [...HARD_DETERMINISTIC_TASKS, ...jbTasks];
    const splits = {
        training: all.filter(t => t.split === 'training'),
        optimization: all.filter(t => t.split === 'optimization'),
        validation: all.filter(t => t.split === 'validation'),
        final_holdout: all.filter(t => t.split === 'final_holdout')
    };

    // Enforce strict disjointness invariant
    const seenIds = new Set();
    for (const [splitName, list] of Object.entries(splits)) {
        for (const t of list) {
            if (seenIds.has(t.id)) {
                throw new Error(`Split contamination detected: duplicate task id '${t.id}' in '${splitName}'`);
            }
            seenIds.add(t.id);
        }
    }
    return splits;
}

/**
 * Strip all hidden evaluation data before passing a task to any agent or proposer!
 */
function sanitizeTaskForAgent(task) {
    return {
        id: task.id,
        split: task.split,
        domain: task.domain,
        prompt: task.prompt,
        evalMode: task.evalMode
    };
}

/**
 * Evaluate a task output using the appropriate independent evaluator.
 */
async function evaluateTaskOutput(task, rawOutput, { judgeCallFn = null } = {}) {
    if (task.evalMode === 'deterministic_node') {
        return evaluateDeterministicNodeCode(rawOutput, task.hiddenEvaluator);
    }
    if (task.evalMode === 'deterministic_json') {
        return evaluateStructuredJsonInvariants(rawOutput, task.hiddenEvaluator.invariants);
    }
    if (task.evalMode === 'jobbench_rubric') {
        return evaluateJobBenchWeightedRubric(rawOutput, task.hiddenEvaluator.hiddenRubrics, judgeCallFn);
    }
    throw new Error(`Unknown evalMode: ${task.evalMode}`);
}

// =========================================================================
// STATISTICAL CONFIDENCE INTERVALS (T-INTERVAL + SEEDED BOOTSTRAP PAIRED DELTA CI)
// =========================================================================

function mulberry32(seed) {
    let a = Number(seed) >>> 0;
    return function () {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const T_CRIT_95 = {
    1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365,
    8: 2.306, 9: 2.262, 10: 2.228, 12: 2.179, 15: 2.131, 20: 2.086, 30: 2.042
};

function getTCritical95(df) {
    if (df <= 0) return 1.96;
    if (T_CRIT_95[df]) return T_CRIT_95[df];
    if (df > 30) return 1.96;
    const keys = Object.keys(T_CRIT_95).map(Number).sort((a, b) => a - b);
    for (const k of keys) {
        if (k >= df) return T_CRIT_95[k];
    }
    return 1.96;
}

function computeConfidenceInterval95(values = []) {
    const nums = values.map(Number).filter(Number.isFinite);
    const n = nums.length;
    if (n === 0) return { n: 0, mean: 0, std: 0, ci95Low: 0, ci95High: 0 };
    const mean = nums.reduce((s, x) => s + x, 0) / n;
    if (n === 1) return { n: 1, mean: Number(mean.toFixed(4)), std: 0, ci95Low: Number(mean.toFixed(4)), ci95High: Number(mean.toFixed(4)) };
    const variance = nums.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1);
    const std = Math.sqrt(variance);
    const se = std / Math.sqrt(n);
    const halfWidth = getTCritical95(n - 1) * se;
    return {
        n,
        mean: Number(mean.toFixed(4)),
        std: Number(std.toFixed(4)),
        se: Number(se.toFixed(4)),
        ci95Low: Number((mean - halfWidth).toFixed(4)),
        ci95High: Number((mean + halfWidth).toFixed(4))
    };
}

function computePairedBootstrapDeltaCI(baseValues = [], candValues = [], { iterations = 2000, seed = 42 } = {}) {
    const n = Math.min(baseValues.length, candValues.length);
    if (n === 0) return { n: 0, meanDelta: 0, ci95Low: 0, ci95High: 0, statisticallySignificantPositive: false };
    const deltas = [];
    for (let i = 0; i < n; i++) deltas.push(Number(candValues[i]) - Number(baseValues[i]));
    const meanDelta = deltas.reduce((s, x) => s + x, 0) / n;

    const rng = mulberry32(seed);
    const bootMeans = [];
    for (let b = 0; b < iterations; b++) {
        let sum = 0;
        for (let i = 0; i < n; i++) {
            sum += deltas[Math.floor(rng() * n)];
        }
        bootMeans.push(sum / n);
    }
    bootMeans.sort((a, b) => a - b);
    const low = bootMeans[Math.floor(0.025 * iterations)];
    const high = bootMeans[Math.floor(0.975 * iterations)];
    return {
        n,
        meanDelta: Number(meanDelta.toFixed(4)),
        ci95Low: Number(low.toFixed(4)),
        ci95High: Number(high.toFixed(4)),
        statisticallySignificantPositive: low > 0,
        method: `paired_bootstrap_B${iterations}_seed${seed}`
    };
}

module.exports = {
    EXTERNAL_BENCHMARK_STATUS,
    buildBenchmarkSplits,
    sanitizeTaskForAgent,
    evaluateTaskOutput,
    evaluateDeterministicNodeCode,
    evaluateStructuredJsonInvariants,
    evaluateJobBenchWeightedRubric,
    computeConfidenceInterval95,
    computePairedBootstrapDeltaCI,
    extractCodeBlock,
    extractJsonBlock
};
