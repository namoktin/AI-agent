import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_12_live.json', encoding='utf-8') as f:
    d = json.load(f)

print(f"Iteration 12 Snapshot (up to task {d.get('current_task')}/20):")
print(f"L2: {d.get('l2_score')} | L3: {d.get('l3_score')}")
print("-" * 65)
for r in d.get('results', []):
    tid = r['task_id'][:8]
    lvl = r['level']
    ok = "PASS" if r.get('is_correct') else "FAIL"
    pred = str(r.get('extracted'))[:22]
    exp = str(r.get('expected'))[:22]
    t = f"{r.get('execution_time', 0):.1f}s"
    err = f" | Err: {r.get('error')}" if r.get('error') else ""
    print(f"[{lvl}] {tid} | {ok:4s} | {t:>6s} | Pred: {pred:22s} | Exp: {exp}{err}")
