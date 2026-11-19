import json
import glob
import re
from pathlib import Path

results_dir = Path("C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results")
files = glob.glob(str(results_dir / "iteration_*_results.json"))

def get_num(p):
    m = re.search(r"iteration_(\d+)_results\.json", p)
    return int(m.group(1)) if m else -1

files = sorted(files, key=get_num)

print(f"{'Iter':<6} | {'L2 Score':<10} | {'L3 Score':<10} | {'Total Score':<12} | {'Avg Time (s)':<12} | {'Timeouts (>500s)':<16} | {'Pass Tasks'}")
print("-" * 95)

records = []
for f in files:
    try:
        with open(f, 'r', encoding='utf-8') as fp:
            d = json.load(fp)
        it_num = d.get('iteration', get_num(f))
        l2 = d.get('l2_score', 'N/A')
        l3 = d.get('l3_score', 'N/A')
        res = d.get('results', [])
        correct = sum(1 for r in res if r.get('is_correct'))
        total = len(res)
        times = [r.get('execution_time', 0) for r in res]
        avg_time = sum(times) / len(times) if times else 0
        timeouts = sum(1 for t in times if t >= 500)
        
        l2_tasks = [r for r in res if r.get('level') == 2]
        l3_tasks = [r for r in res if r.get('level') == 3]
        l2_pass = sum(1 for r in l2_tasks if r.get('is_correct'))
        l3_pass = sum(1 for r in l3_tasks if r.get('is_correct'))
        
        records.append({
            'iter': it_num,
            'l2_str': str(l2),
            'l3_str': str(l3),
            'l2_pass': l2_pass,
            'l2_total': len(l2_tasks),
            'l3_pass': l3_pass,
            'l3_total': len(l3_tasks),
            'correct': correct,
            'total': total,
            'avg_time': avg_time,
            'timeouts': timeouts
        })
    except Exception as e:
        pass

for r in records[-15:]:
    print(f"{r['iter']:<6} | {r['l2_pass']}/{r['l2_total']:<8} | {r['l3_pass']}/{r['l3_total']:<8} | {r['correct']}/{r['total']:<10} | {r['avg_time']:<12.1f} | {r['timeouts']:<16} | L2:{r['l2_pass']}, L3:{r['l3_pass']}")

# Also inspect live 54
live_54 = results_dir / "iteration_54_live.json"
if live_54.exists():
    with open(live_54, 'r', encoding='utf-8') as fp:
        d54 = json.load(fp)
    res54 = d54.get('results', [])
    times54 = [r.get('execution_time', 0) for r in res54]
    avg54 = sum(times54)/len(times54) if times54 else 0
    print("-" * 95)
    print(f"Iter 54 (LIVE partial {len(res54)} tasks): L2 Pass: {d54.get('l2_score')}, Avg Time: {avg54:.1f}s")
    for r in res54:
        status = "✅ PASS" if r.get('is_correct') else "❌ FAIL"
        print(f"  [{r['task_id'][:8]}] L{r['level']} - {status} ({r.get('execution_time', 0):.1f}s): Exp '{r.get('expected')}' | Pred '{r.get('extracted')}'")
