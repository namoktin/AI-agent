import json
from pathlib import Path

live_path = Path(r"C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\l1_l2_all_live.json")
if not live_path.exists():
    print("Live file does not exist yet.")
    exit()

with open(live_path, "r", encoding="utf-8") as f:
    d = json.load(f)

print("=" * 60)
print(f"TIẾN ĐỘ BENCHMARK GAIA (LEVEL 1 & LEVEL 2)")
print("=" * 60)
print(f"Tổng số đã hoàn thành: {d.get('completed_tasks')} / {d.get('total_tasks')}")
print(f"Level 1: {d.get('l1_correct')} / {d.get('l1_completed')} ({d.get('l1_accuracy')})")
print(f"Level 2: {d.get('l2_correct')} / {d.get('l2_completed')} ({d.get('l2_accuracy')})")
print(f"Tổng điểm: {d.get('total_correct')} / {d.get('completed_tasks')} ({d.get('total_accuracy')})")
print("=" * 60)
print("CHI TIẾT TỪNG TÁC VỤ:")
for idx, r in enumerate(d.get("results", []), 1):
    verdict = "✅ PASS" if r.get("is_correct") else "❌ FAIL"
    tid = r.get("task_id", "")[:8]
    lvl = r.get("level")
    t = r.get("execution_time", 0)
    raw = r.get("raw_extracted", "")
    exp = r.get("expected", "")
    err = r.get("error")
    err_str = f" [Lỗi: {err}]" if err else ""
    print(f"{idx:2d}. [{tid}] L{lvl} -> {verdict} ({t:.1f}s) | Raw: '{raw}' | Expected: '{exp}'{err_str}")
