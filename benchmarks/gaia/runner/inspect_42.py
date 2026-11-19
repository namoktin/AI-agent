import json

with open('C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_42_results.json', 'r', encoding='utf-8') as f:
    d42 = json.load(f)

print('=== ITERATION 42 TASKS ===')
for r in d42['results']:
    print(f"L{r['level']} [{r['task_id'][:8]}] Correct={r['is_correct']}: Exp={r['expected']!r} | Pred={r['extracted']!r}")
    print(f"   Q: {r['question'][:120]}")
