import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_17_results.json', encoding='utf-8') as f:
    data = json.load(f)

for r in data['results']:
    if not r['is_correct']:
        print(f"=== TASK {r['task_id'][:8]} ===")
        print(f"Expected: '{r['expected']}' | Extracted: '{r['extracted']}'")
        raw = r['raw_output']
        print("--- first 200 chars ---")
        print(raw[:200])
        print("--- last 300 chars ---")
        print(raw[-300:])
        print("\n" + "="*50 + "\n")
