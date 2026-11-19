import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_11_results.json', encoding='utf-8') as f:
    d = json.load(f)

for r in d['results']:
    if not r['is_correct']:
        tid = r['task_id'][:8]
        lvl = r['level']
        print(f"==================================================")
        print(f"TASK {tid} (Level {lvl})")
        print(f"Extracted: '{r['extracted']}'")
        print(f"Expected:  '{r['expected']}'")
        print(f"--- Last 600 chars of raw_output ---")
        print(r['raw_output'][-600:] if r['raw_output'] else "EMPTY RAW OUTPUT")
        print()
