import json

with open('benchmarks/gaia/results/iteration_42_live.json', 'r', encoding='utf-8') as f:
    d = json.load(f)

print("Iteration 42:")
print(f"L2: {d.get('l2_score')} | L3: {d.get('l3_score')}")
results = d.get('results', [])
empty_count = sum(1 for r in results if not (r.get('extracted') or r.get('model_answer') or '').strip())
print(f"Empty answers in It 42: {empty_count} / {len(results)}")
for r in results:
    passed = r.get('is_correct', False) or r.get('passed', False)
    mark = "PASS" if passed else "FAIL"
    pred = r.get('extracted') or r.get('model_answer')
    exp = r.get('expected') or r.get('ground_truth')
    t = r.get('execution_time')
    print(f"[{mark}] L{r.get('level')} [{r.get('task_id')[:8]}] t={t:.1f}s | Pred: {repr(pred)} | GT: {repr(exp)}")
