import json

for it_num in [8, 9, 10]:
    path = f'C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_{it_num}_results.json'
    try:
        with open(path, encoding='utf-8') as f:
            d = json.load(f)
        results = d.get('results', [])
        l2_pass = sum(1 for r in results if r.get('level') == 2 and r.get('is_correct'))
        l2_total = sum(1 for r in results if r.get('level') == 2)
        l3_pass = sum(1 for r in results if r.get('level') == 3 and r.get('is_correct'))
        l3_total = sum(1 for r in results if r.get('level') == 3)
        print(f"=== Iteration {it_num} ===")
        print(f"L2: {l2_pass}/{l2_total} | L3: {l3_pass}/{l3_total} | Total: {l2_pass + l3_pass}/{len(results)}")
        for r in results:
            tid = r['task_id'][:8]
            lvl = r['level']
            ok = "PASS" if r.get('is_correct') else "FAIL"
            pred = str(r.get('extracted'))[:20]
            exp = str(r.get('expected'))[:20]
            print(f"  [{lvl}] {tid}: {ok} | Pred: {pred} | Exp: {exp}")
    except Exception as e:
        print(f"Err loading it {it_num}: {e}")
