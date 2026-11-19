import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_16_results.json', encoding='utf-8') as f:
    data = json.load(f)

for r in data['results']:
    if not r['is_correct']:
        print(f"=== TASK {r['task_id'][:8]} (L{2 if r['task_id'] in ['e4e91f1c','e0c10771','dd3c7503','366e2f2b','0e9e85b8','e9a2c537','7a4a336d','e29834fd','023e9d44','853c8244'] else 3}) ===")
        print(f"Expected: '{r['expected']}' | Extracted: '{r['extracted']}'")
        raw = r['raw_output']
        print("--- first 250 chars ---")
        print(raw[:250])
        print("--- last 350 chars ---")
        print(raw[-350:])
        print("\n" + "="*50 + "\n")
