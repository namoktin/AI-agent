import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_11_results.json', encoding='utf-8') as f:
    d = json.load(f)

for r in d['results']:
    tid = r['task_id'][:8]
    if tid in ['c526d8d6', 'da52d699', 'bec74516', '4d51c4bf']:
        print(f"==================================================")
        print(f"FULL RAW OUTPUT FOR {tid} (len={len(r['raw_output'])})")
        print(r['raw_output'])
