import json

tasks = json.load(open('benchmarks/gaia/data/tasks_for_agent.json', encoding='utf-8'))
gt = json.load(open('benchmarks/gaia/data/ground_truth_evaluator.json', encoding='utf-8'))

l2 = [t for t in tasks if t['level'] == 2]
print(f"Total Level 2 tasks: {len(l2)}")
for i, t in enumerate(l2[:30]):
    tid = t['task_id']
    g = str(gt.get(tid, {}).get('final_answer', ''))
    q = t['question'].replace('\n', ' ')[:75]
    fname = t.get('file_name', 'None') or 'None'
    print(f"{i:2d} | {tid[:8]} | Ans: {g[:20]:20s} | File: {fname[:15]:15s} | {q}")
