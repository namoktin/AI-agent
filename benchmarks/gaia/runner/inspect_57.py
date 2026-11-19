import json

with open('C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_57_live.json', 'r', encoding='utf-8') as f:
    d = json.load(f)

print(f"Current task: {d.get('current_task')}/20 | L2: {d.get('l2_score')} | L3: {d.get('l3_score')}")
for r in d.get('results', []):
    status = "✅ PASS" if r.get('is_correct') else "❌ FAIL"
    exp = str(r.get('expected'))
    pred = str(r.get('extracted'))
    print(f"L{r['level']} [{r['task_id'][:8]}] {status} | Pred: '{pred}' | Exp: '{exp}'")
