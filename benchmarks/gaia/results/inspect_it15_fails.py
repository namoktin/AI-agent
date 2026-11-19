import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_15_results.json', encoding='utf-8') as f:
    data = json.load(f)

for r in data['results']:
    if not r['is_correct']:
        print(f"=== TASK {r['task_id'][:8]} ===")
        print(f"Expected: '{r['expected']}' | Extracted: '{r['extracted']}'")
        raw = r['raw_output']
        print("--- first 250 chars ---")
        print(raw[:250])
        print("--- last 400 chars ---")
        print(raw[-400:])
        print("\n" + "="*50 + "\n")
