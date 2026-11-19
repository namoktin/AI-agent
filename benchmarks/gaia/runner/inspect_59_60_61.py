import json

def inspect_round(r_num):
    f = f'C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_{r_num}_results.json'
    try:
        with open(f, 'r', encoding='utf-8') as fp:
            d = json.load(fp)
        print(f"\n================ ITERATION {r_num} (L2: {d.get('l2_score')}, L3: {d.get('l3_score')}) ================")
        for r in d.get('results', []):
            st = "✅ PASS" if r.get('is_correct') else "❌ FAIL"
            print(f"L{r['level']} [{r['task_id'][:8]}] {st} ({r.get('execution_time', 0):.1f}s) | Pred: '{r.get('extracted')}' | Exp: '{r.get('expected')}'")
    except Exception as e:
        print(f"Error {r_num}: {e}")

inspect_round(59)
inspect_round(60)

# Check 61 live
f61 = 'C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_61_live.json'
try:
    with open(f61, 'r', encoding='utf-8') as fp:
        d61 = json.load(fp)
    print(f"\n================ ITERATION 61 LIVE (Task {d61.get('current_task')}/20 | L2: {d61.get('l2_score')}, L3: {d61.get('l3_score')}) ================")
    for r in d61.get('results', []):
        st = "✅ PASS" if r.get('is_correct') else "❌ FAIL"
        print(f"L{r['level']} [{r['task_id'][:8]}] {st} ({r.get('execution_time', 0):.1f}s) | Pred: '{r.get('extracted')}' | Exp: '{r.get('expected')}'")
except Exception as e:
    print(f"Error 61 live: {e}")
