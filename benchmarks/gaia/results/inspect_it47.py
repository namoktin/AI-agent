import json

with open('benchmarks/gaia/results/iteration_47_live.json', 'r', encoding='utf-8') as f:
    data = json.load(f)

results = data.get("results", [])
for v in results:
    if not v.get('is_correct'):
        tid = v.get('task_id')
        lvl = v.get('level')
        q = v.get('question')
        fn = v.get('file_name')
        exp = v.get('expected')
        ext = v.get('extracted')
        raw = v.get('raw_output', '')
        # print summary
        print("="*60)
        print(f"FAILED TASK: L{lvl} [{tid}]")
        print(f"File: {fn}")
        print(f"Question: {q[:200]}...")
        print(f"Expected: {exp}")
        print(f"Extracted: {ext}")
        print(f"Raw Output (tail 300 chars): {repr(raw[-300:] if raw else '')}")
