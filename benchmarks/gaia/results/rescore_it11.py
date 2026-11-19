import json, sys
sys.path.append(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\runner')
from scoring import compare_answers

path = r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_11_results.json'
with open(path, 'r', encoding='utf-8') as f:
    d = json.load(f)

l2_correct = 0
l3_correct = 0

for r in d['results']:
    pred = r.get('extracted', '')
    gt = r.get('expected', '')
    ok = compare_answers(pred, gt)
    r['is_correct'] = ok
    if r['level'] == 2 and ok: l2_correct += 1
    if r['level'] == 3 and ok: l3_correct += 1

d['l2_score'] = f"{l2_correct}/10"
d['l3_score'] = f"{l3_correct}/10"
d['target_met'] = (l2_correct >= 7 and l3_correct >= 7)

with open(path, 'w', encoding='utf-8') as f:
    json.dump(d, f, ensure_ascii=False, indent=2)

print(f"Re-scored Iteration 11:")
print(f"Level 2: {l2_correct}/10 ({l2_correct*10}%)")
print(f"Level 3: {l3_correct}/10 ({l3_correct*10}%)")
