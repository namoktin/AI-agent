import json
import re
import statistics
from pathlib import Path

ROOT = Path(r"C:\Users\Nam\Desktop\AI agent")
RES_DIR = ROOT / "benchmarks" / "gaia" / "results"
SERVER_LOG = Path(r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-50649.log")

def load_run(fname):
    with open(RES_DIR / fname, "r", encoding="utf-8") as f:
        data = json.load(f)
    by_id = {r["task_id"]: r for r in data["results"]}
    return data, by_id

r1_data, r1 = load_run("level1_evaluation_run1_24_of_53.json")
r2_data, r2 = load_run("level1_evaluation_run2_26_of_53.json")
r3_data, r3 = load_run("level1_evaluation_final.json")

all_ids = sorted(r3.keys())

def stats(data, m):
    times = [r.get("execution_time", 0) for r in m.values() if r.get("execution_time") is not None]
    passed = sum(1 for r in m.values() if r.get("is_correct"))
    leaks = sum(1 for r in m.values() if r.get("has_leak"))
    errors = sum(1 for r in m.values() if r.get("error"))
    return {
        "passed": passed,
        "total": len(m),
        "pct": passed / len(m) * 100,
        "leaks": leaks,
        "errors": errors,
        "avg_s": statistics.mean(times) if times else 0,
        "med_s": statistics.median(times) if times else 0,
        "max_s": max(times) if times else 0,
        "min_s": min(times) if times else 0,
    }

s1, s2, s3 = stats(r1_data, r1), stats(r2_data, r2), stats(r3_data, r3)
print("=== SUMMARY METRICS ===")
for name, s in [("Run 1", s1), ("Run 2", s2), ("Run 3", s3)]:
    print(f"{name}: {s['passed']}/{s['total']} ({s['pct']:.2f}%) | Leaks={s['leaks']} | Errs={s['errors']} | Avg={s['avg_s']:.1f}s | Med={s['med_s']:.1f}s | Max={s['max_s']:.1f}s")

gained_vs_r2 = [tid for tid in all_ids if r3[tid]["is_correct"] and not r2[tid]["is_correct"]]
lost_vs_r2 = [tid for tid in all_ids if not r3[tid]["is_correct"] and r2[tid]["is_correct"]]
always_pass = [tid for tid in all_ids if r1[tid]["is_correct"] and r2[tid]["is_correct"] and r3[tid]["is_correct"]]
still_fail_r3 = [tid for tid in all_ids if not r3[tid]["is_correct"]]

print(f"\n=== DELTA RUN 2 -> RUN 3 ===")
print(f"Gained ({len(gained_vs_r2)}):")
for tid in gained_vs_r2:
    print(f"  + {tid[:8]} | R1={int(r1[tid]['is_correct'])} | R2={r2[tid].get('extracted')!r} -> R3={r3[tid].get('extracted')!r} | GT={r3[tid].get('expected')!r} | {r3[tid].get('execution_time',0):.1f}s")

print(f"\nLost / Regressed ({len(lost_vs_r2)}):")
for tid in lost_vs_r2:
    print(f"  - {tid[:8]} | R1={int(r1[tid]['is_correct'])} | R2={r2[tid].get('extracted')!r} -> R3={r3[tid].get('extracted')!r} | GT={r3[tid].get('expected')!r} | {r3[tid].get('execution_time',0):.1f}s")

print(f"\nConsistent PASS across all 3 runs: {len(always_pass)}/53")

# Phase 4 Gate 14 breakdown
gate14_prefixes = ["7673d772", "b816bfce", "5188369a", "e142056d", "65afbc8a", "a1e91b78", "cca530fc", "3f57289b",
                   "1f975693", "cffe0e32", "50ad0280", "99c9cc74", "c714ab3a", "4b6bb594"]
print("\n=== GATE 14 TASKS IN RUN 3 ===")
g_pass = 0
for p in gate14_prefixes:
    matches = [tid for tid in all_ids if tid.startswith(p)]
    if matches:
        tid = matches[0]
        ok = r3[tid]["is_correct"]
        if ok: g_pass += 1
        print(f"  {'PASS' if ok else 'FAIL'} {tid[:8]} | R1={int(r1[tid]['is_correct'])} R2={int(r2[tid]['is_correct'])} R3={int(ok)} | Ans={r3[tid].get('extracted')!r} | GT={r3[tid].get('expected')!r} | {r3[tid].get('execution_time',0):.1f}s")
print(f"Gate 14 in Run 3: {g_pass}/{len(gate14_prefixes)}")

print(f"\n=== ALL {len(still_fail_r3)} FAILED TASKS IN RUN 3 ===")
for tid in still_fail_r3:
    print(f"  {tid[:8]} | R1={int(r1[tid]['is_correct'])} R2={int(r2[tid]['is_correct'])} | Ans={str(r3[tid].get('extracted'))[:50]!r} | GT={str(r3[tid].get('expected'))[:50]!r} | {r3[tid].get('execution_time',0):.1f}s")

# Cleanup temp scripts
for rel in ["scripts/test_vision.js", "scripts/run_single_task.js", "scripts/probe_models.js", "scripts/sanity_check_3.py"]:
    p = ROOT / rel
    if p.exists():
        p.unlink()
        print(f"Cleaned up: {rel}")

# Parse server log telemetry
if SERVER_LOG.exists():
    txt = SERVER_LOG.read_text(encoding="utf-8", errors="ignore")
    # Split after Run 3 started (first gaia_l1_0383a3ee or 11af4e1a)
    m_start = re.search(r"0383a3ee|11af4e1a", txt)
    run3_log = txt[m_start.start():] if m_start else txt
    model_router_fast = len(re.findall(r"Model:\s*\[gemini-3\.1-flash-lite\]", run3_log))
    model_router_smart = len(re.findall(r"Model:\s*\[gemini-3\.5-flash\]", run3_log))
    fin_smart_ok = len(re.findall(r"\[Finalize\] status=200, ok=true, model=gemini-3\.5-flash", run3_log))
    fin_fast_ok = len(re.findall(r"\[Finalize\] status=200, ok=true, model=gemini-3\.1-flash-lite", run3_log))
    fin_other_ok = len(re.findall(r"\[Finalize\] status=200, ok=true, model=(?!gemini-3\.5-flash|gemini-3\.1-flash-lite)", run3_log))
    img_smart = len(re.findall(r"\[AnalyzeImage\] SMART_MODEL", run3_log))
    img_fast = len(re.findall(r"\[AnalyzeImage\] FAST_MODEL", run3_log))
    smart_429 = len(re.findall(r"SMART_MODEL \[gemini-3\.5-flash\].*HTTP 429", run3_log))
    smart_pool_empty = len(re.findall(r"Toàn bộ pool keys đã dùng hết SMART_MODEL", run3_log))
    fast_429 = len(re.findall(r"HTTP 429 on model \[gemini-3\.1-flash-lite\]", run3_log))
    all_429 = len(re.findall(r"HTTP 429", run3_log))
    exec_sync_errs = len(re.findall(r"spawnSync|ETIMEDOUT", run3_log))

    print("\n=== SERVER LOG TELEMETRY (RUN 3) ===")
    print(f"ModelRouter FAST (gemini-3.1-flash-lite) dispatches: {model_router_fast}")
    print(f"ModelRouter SMART (gemini-3.5-flash) dispatches:     {model_router_smart}")
    print(f"Finalize SMART_MODEL success:                        {fin_smart_ok}")
    print(f"Finalize FAST_MODEL success:                         {fin_fast_ok}")
    print(f"Finalize other fallback success:                     {fin_other_ok}")
    print(f"AnalyzeImage SMART_MODEL success:                    {img_smart}")
    print(f"AnalyzeImage FAST_MODEL success:                     {img_fast}")
    print(f"SMART_MODEL HTTP 429 cooldown triggers:              {smart_429}")
    print(f"SMART_MODEL instant pool-skip events (0ms):          {smart_pool_empty}")
    print(f"FAST_MODEL HTTP 429 events:                          {fast_429}")
    print(f"Total HTTP 429 mentions in Run 3 log:                {all_429}")
    print(f"spawnSync / ETIMEDOUT mentions:                      {exec_sync_errs}")
