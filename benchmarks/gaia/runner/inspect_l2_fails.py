import json

data = json.load(open('benchmarks/gaia/results/level2_v73_live.json', encoding='utf-8'))
print(f"Tổng số câu L2 đã xong: {len(data['results'])}, Đúng: {data.get('correct_tasks')}/{len(data['results'])} ({data.get('accuracy')})")
print()

for r in data['results']:
    if not r.get('is_correct'):
        print('='*70)
        print(f"ID: {r['task_id'][:8]} | File: {r.get('file_name')} | Err: {r.get('error')}")
        print(f"Q: {r['question']}")
        print(f"Exp: {repr(r.get('expected'))}")
        print(f"Ext: {repr(r.get('extracted'))}")
        raw = r.get('raw_output', '')
        print(f"Raw: {raw[:300]}...")
