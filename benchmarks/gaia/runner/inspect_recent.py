import json
from pathlib import Path

results_dir = Path("C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results")

for it in [51, 52, 53]:
    f = results_dir / f"iteration_{it}_results.json"
    with open(f, 'r', encoding='utf-8') as fp:
        d = json.load(fp)
    res = d.get('results', [])
    l2 = [r for r in res if r['level'] == 2]
    l3 = [r for r in res if r['level'] == 3]
    l2_p = [r for r in l2 if r['is_correct']]
    l3_p = [r for r in l3 if r['is_correct']]
    print(f"\n================ ITERATION {it} ================")
    print(f"L2 Score: {len(l2_p)}/10, L3 Score: {len(l3_p)}/10")
    print("L2 Passes:", [r['task_id'][:8] for r in l2_p])
    print("L3 Passes:", [r['task_id'][:8] for r in l3_p])
    print("L2 Fails:", [(r['task_id'][:8], r['expected'], r['extracted']) for r in l2 if not r['is_correct']])
    print("L3 Fails:", [(r['task_id'][:8], r['expected'], r['extracted']) for r in l3 if not r['is_correct']])
