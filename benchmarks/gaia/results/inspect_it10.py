import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_10_results.json', encoding='utf-8') as f:
    d = json.load(f)

for r in d['results']:
    tid = r['task_id'][:8]
    lvl = r['level']
    p = 'PASS' if r.get('pass') else 'FAIL'
    pred = str(r.get('model_answer'))[:25]
    gt = str(r.get('ground_truth'))[:25]
    print(f"{tid} | L{lvl} | {p:4s} | Pred: {pred:25s} | GT: {gt}")
