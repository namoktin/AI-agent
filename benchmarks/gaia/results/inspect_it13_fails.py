import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_13_results.json', encoding='utf-8') as f:
    d = json.load(f)

for r in d['results']:
    tid = r['task_id'][:8]
    if tid in ['983bba7c', '2dfc4c37', '8d46b8d6', 'de9887f5', '4d51c4bf', '9b54f9d9']:
        print(f"==================================================")
        print(f"TASK {tid} (Level {r['level']})")
        print(f"Extracted: '{r['extracted']}'")
        print(f"Expected:  '{r['expected']}'")
        print(f"Raw output (first 400 chars):")
        print(r['raw_output'][:400] if r['raw_output'] else "EMPTY")
        print(f"Raw output (last 400 chars):")
        print(r['raw_output'][-400:] if r['raw_output'] else "EMPTY")
        print()
