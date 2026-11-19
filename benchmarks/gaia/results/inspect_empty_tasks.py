import json

with open('benchmarks/gaia/results/iteration_49_live.json', 'r', encoding='utf-8') as f:
    data = json.load(f)

for v in data.get("results", []):
    tid = v.get("task_id", "")
    if any(k in tid for k in ["9e1fc53b", "0512426f", "6b078778", "d1af70ea"]):
        print("="*60)
        print(f"Task {tid[:8]}: Expected {v.get('expected')}")
        print(f"Extracted: {repr(v.get('extracted'))}")
        print(f"Raw output len: {len(v.get('raw_output') or '')}")
        print(f"Raw output tail: {repr((v.get('raw_output') or '')[-500:])}")
