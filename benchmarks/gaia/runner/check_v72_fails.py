import json

d1 = json.load(open('benchmarks/gaia/results/level1_v72_full3_final.json', encoding='utf-8'))
f1 = [r for r in d1['results'] if not r.get('is_correct')]
print(f"=== LEVEL 1 FAILURES ({len(f1)}/{len(d1['results'])}): ===")
for r in f1:
    print(f"ID: {r['task_id'][:8]} | file: {r.get('file_name')} | exp: {repr(r.get('expected'))[:25]} | ext: {repr(r.get('extracted'))[:25]} | err: {r.get('error')}")

d2 = json.load(open('benchmarks/gaia/results/level2_v72_full3_final.json', encoding='utf-8'))
f2 = [r for r in d2['results'] if not r.get('is_correct')]
print(f"\n=== LEVEL 2 FAILURES ({len(f2)}/{len(d2['results'])}): ===")
for r in f2:
    print(f"ID: {r['task_id'][:8]} | file: {r.get('file_name')} | exp: {repr(r.get('expected'))[:25]} | ext: {repr(r.get('extracted'))[:25]} | err: {r.get('error')}")
