import json

with open('C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_58_live.json', 'r', encoding='utf-8') as f:
    d = json.load(f)

print(f"Iter 58 Live Status: Task {d.get('current_task')}/{d.get('total_tasks')} | L2: {d.get('l2_score')} | L3: {d.get('l3_score')}")
for r in d.get('results', []):
    status = "✅ PASS" if r.get('is_correct') else "❌ FAIL"
    exp = str(r.get('expected'))
    pred = str(r.get('extracted'))
    print(f"L{r['level']} [{r['task_id'][:8]}] {status} ({r.get('execution_time', 0):.1f}s) | Pred: '{pred}' | Exp: '{exp}'")
