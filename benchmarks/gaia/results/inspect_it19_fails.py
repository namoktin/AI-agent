import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\iteration_19_results.json', encoding='utf-8') as f:
    data = json.load(f)

for r in data['results']:
    tid = r['task_id'][:8]
    if tid in ['384d0dd8', 'ebbc1f13', '0bdb7c40', 'bec74516']:
        print(f"=== TASK {tid} ===")
        print("Extracted:", repr(r['extracted']))
        print("Expected:", repr(r['expected']))
        print("Raw output (last 400 chars):")
        print(r['raw_output'][-400:])
        print("\n" + "="*50 + "\n")
