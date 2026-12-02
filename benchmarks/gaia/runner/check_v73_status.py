import json
from pathlib import Path

def print_level_status(lvl):
    p = Path(f"benchmarks/gaia/results/level{lvl}_v73_live.json")
    if not p.exists():
        print(f"Level {lvl}: File chưa tồn tại.")
        return
    data = json.loads(p.read_text(encoding="utf-8"))
    tot = data.get("completed", 0)
    max_tot = data.get("total_tasks", 0)
    correct = data.get("correct_tasks", 0)
    acc = data.get("accuracy", "0%")
    results = data.get("results", [])

    print(f"==================================================")
    print(f"📊 LEVEL {lvl}: {correct}/{tot} ĐÚNG ({acc}) — Tiến độ: {tot}/{max_tot} ({tot/max_tot*100:.1f}%)")
    print(f"==================================================")
    print("Các câu đã hoàn thành:")
    for i, r in enumerate(results, 1):
        status = "✅ PASS" if r.get("is_correct") else ("💥 ERR" if r.get("error") else "❌ FAIL")
        pred = repr(r.get("extracted", ""))
        gt = repr(r.get("expected", ""))
        fn = f" [{r['file_name']}]" if r.get("file_name") else ""
        print(f"  {i:02d}. [{r['task_id'][:8]}]{fn} {status} ({r.get('execution_time', 0):.1f}s) | Pred: {pred[:28]} | GT: {gt[:28]}")

print_level_status(1)
print()
print_level_status(2)
