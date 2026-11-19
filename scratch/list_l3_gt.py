import json

tasks = json.load(open('benchmarks/gaia/data/tasks_for_agent.json', encoding='utf-8'))
gt = json.load(open('benchmarks/gaia/data/ground_truth_evaluator.json', encoding='utf-8'))

l3 = [t for t in tasks if t['level'] == 3]
print(f"Total Level 3 tasks: {len(l3)}")
for i, t in enumerate(l3):
    tid = t['task_id']
    g = str(gt.get(tid, ''))
    q = t['question'].replace('\n', ' ')[:80]
    fname = t.get('file_name', 'None')
    print(f"{i:2d} | {tid[:8]} | File: {fname[:20]:20s} | GT: {g[:25]:25s} | {q}")
