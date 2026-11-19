import json

with open('C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_63_live.json', 'r', encoding='utf-8') as f:
    d = json.load(f)

for r in d.get('results', []):
    if not r.get('is_correct'):
        tid = r['task_id'][:8]
        raw = r.get('raw_output', '')
        err = r.get('error')
        ext = r.get('extracted')
        exp = r.get('expected')
        print(f"[{tid}] Exp: {exp!r} | Ext: {ext!r} | Err: {err!r} | RawLen: {len(raw)} | RawSnippet: {raw[:150]!r}")
