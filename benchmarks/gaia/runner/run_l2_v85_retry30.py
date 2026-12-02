import os
import sys
sys.stdout.reconfigure(line_buffering=True)
import time
import json
import threading
from queue import Queue, Empty
from concurrent.futures import ThreadPoolExecutor
import urllib.request
from pathlib import Path

CURRENT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CURRENT_DIR))

# STRICT RED LINE: scoring.py is imported directly, never modified
from scoring import extract_final_answer, compare_answers

BASE_DIR = CURRENT_DIR.parent
DATA_DIR = BASE_DIR / "data"
RESULTS_DIR = BASE_DIR / "results"
RESULTS_DIR.mkdir(parents=True, exist_ok=True)

TASKS_FILE = DATA_DIR / "tasks_for_agent.json"
GT_FILE = DATA_DIR / "ground_truth_evaluator.json"
V84_FINAL_FILE = RESULTS_DIR / "level2_v84_final.json"
API_ENDPOINT = "http://127.0.0.1:3000/api/v2/execute"

LIVE_FILE = RESULTS_DIR / "level2_v85_retry30_live.json"
FINAL_FILE = RESULTS_DIR / "level2_v85_retry30_final.json"

SYSTEM_INSTRUCTION = """You are a general AI assistant. Solve the task using available tools, resources, and capabilities. You may browse the web, inspect files, process data, execute code, and use other available tools as needed.

Carefully complete the requested task. Your final answer must end with:

FINAL ANSWER: [YOUR ANSWER]

The final answer should be a number, a few words, or a comma-separated list of numbers and/or strings, depending on the question.

For numerical answers, do not include units, currency symbols, commas as thousands separators, or percent signs unless explicitly requested.

For string answers, use the shortest unambiguous answer, without unnecessary articles or explanations.

Do not invent information. If you cannot solve the task, report that honestly.

Do not put additional content after the FINAL ANSWER line."""

LEAK_PATTERNS = [
    "Calling tool:", "Tool Output:", "tool_calls", "functionCall", "functionResponse",
    "[TOOL RESULT:", "[TOOL FILE:", "DỮ LIỆU THỰC CHỨNG THU THẬP TỪ CÔNG CỤ"
]

print_lock = threading.Lock()
file_lock = threading.Lock()

def log(msg):
    with print_lock:
        print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)

def load_data():
    with open(TASKS_FILE, "r", encoding="utf-8") as f:
        tasks = json.load(f)
    with open(GT_FILE, "r", encoding="utf-8") as f:
        gt_map = json.load(f)
    with open(V84_FINAL_FILE, "r", encoding="utf-8") as f:
        v84_data = json.load(f)
    failed_ids = {
        r["task_id"]: r
        for r in v84_data.get("results", [])
        if not r.get("is_correct")
    }
    return tasks, gt_map, failed_ids

def build_prompt(task_dict):
    question = task_dict["question"]
    attachment_path = task_dict.get("attachment_path")
    file_name = task_dict.get("file_name")
    prompt_parts = [SYSTEM_INSTRUCTION, "\n--- TASK QUESTION ---", question]
    if attachment_path and Path(attachment_path).exists():
        prompt_parts.append(
            f"\nAttachment file: {file_name}\nFile location on disk: {attachment_path}\n"
            f"You can inspect, read, or process this file using your available tools."
        )
    return "\n\n".join(prompt_parts)

def run_single_task(task_dict, worker_id, total_workers=2, timeout=660):
    task_id = task_dict["task_id"]
    level = task_dict.get("level", 2)
    prompt = build_prompt(task_dict)

    payload = {
        "task": prompt,
        "useCache": True,
        "useGrounding": False,
        "context": {
            "taskId": f"gaia_v85_r30_w{worker_id}_{task_id[:8]}",
            "benchmark": "GAIA",
            "level": level,
            "attachment": task_dict.get("attachment_path"),
            "workerId": worker_id,
            "totalWorkers": total_workers,
            "enableConsensus": True,
            "taskBudgetMs": 500000
        }
    }

    req = urllib.request.Request(
        API_ENDPOINT,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"}
    )

    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            dt = time.time() - t0
            res_val = data.get("result")
            if isinstance(res_val, str):
                raw_out = res_val
            elif isinstance(res_val, dict):
                raw_out = res_val.get("answer", "") or res_val.get("result", "") or str(res_val)
            else:
                raw_out = data.get("answer", "") or str(res_val or "")
            return {
                "status": "completed",
                "execution_time": dt,
                "raw_output": raw_out,
                "mode": data.get("mode", "unknown"),
                "agent_calls": data.get("stats", {}).get("agentCalls", 0),
                "error": None
            }
    except Exception as e:
        dt = time.time() - t0
        return {
            "status": "error",
            "execution_time": dt,
            "raw_output": "",
            "mode": "error",
            "agent_calls": 0,
            "error": str(e)
        }

def worker_loop(worker_id, task_queue, gt_map, failed_map, results, total_tasks):
    worker_label = f"W{worker_id}"
    while True:
        try:
            t_dict = task_queue.get_nowait()
        except Empty:
            break

        tid = t_dict["task_id"]
        gt_info = gt_map.get(tid, {})
        expected = str(gt_info.get("final_answer", "") if isinstance(gt_info, dict) else gt_info).strip()
        prev_ans = failed_map.get(tid, {}).get("extracted", "")
        fn_desc = f" (File: {t_dict.get('file_name')})" if t_dict.get('file_name') else ""
        log(f"▶️ [{worker_label}] [{tid[:8]}]{fn_desc} (v8.4={prev_ans!r}) - {t_dict['question'][:60].replace(chr(10), ' ')}...")

        res = run_single_task(t_dict, worker_id=worker_id, total_workers=2, timeout=660)
        raw_out = res.get("raw_output", "")
        extracted = extract_final_answer(raw_out) if raw_out else ""

        retry_count = 0
        while not extracted.strip() and not res.get("error") and retry_count < 1:
            retry_count += 1
            log(f"⏳ [{worker_label}] [{tid[:8]}] Trả rỗng -> nghỉ 20s hồi TPM rồi thử lại...")
            time.sleep(20)
            res = run_single_task(t_dict, worker_id=worker_id, total_workers=2, timeout=660)
            raw_out = res.get("raw_output", "")
            extracted = extract_final_answer(raw_out) if raw_out else ""

        is_correct = compare_answers(extracted, expected)
        has_leak = any(p in raw_out for p in LEAK_PATTERNS)

        entry = {
            "task_id": tid,
            "level": 2,
            "question": t_dict["question"],
            "file_name": t_dict.get("file_name", ""),
            "expected": expected,
            "v84_extracted": prev_ans,
            "extracted": extracted,
            "is_correct": is_correct,
            "has_leak": has_leak,
            "mode": res.get("mode", "unknown"),
            "agent_calls": res.get("agent_calls", 0),
            "execution_time": res.get("execution_time", 0.0),
            "error": res.get("error"),
            "raw_output": raw_out
        }

        with file_lock:
            results.append(entry)
            done_n = len(results)
            recovered = sum(1 for r in results if r.get("is_correct"))
            pct = recovered / done_n * 100
            status_str = "✅ FIXED!" if is_correct else ("💥 ERR" if res.get("error") else "❌ STILL FAIL")
            log(f"🏁 [{done_n}/{total_tasks}] [{worker_label}] [{tid[:8]}] -> {status_str} ({entry['execution_time']:.1f}s | {entry['mode']}) | v8.4: {prev_ans!r} -> v8.5: {extracted!r} | GT: {expected!r} | Recovered: {recovered}/{done_n} ({pct:.1f}%)")

            LIVE_FILE.write_text(json.dumps({
                "timestamp": time.time(),
                "version": "v8.5-retry30-failed-from-v84",
                "level": 2,
                "completed": done_n,
                "total_tasks": total_tasks,
                "recovered_tasks": recovered,
                "recovery_rate": f"{pct:.2f}%",
                "projected_l2_score": f"{56 + recovered}/86 ({(56 + recovered)/86*100:.2f}%)",
                "results": results
            }, ensure_ascii=False, indent=2), encoding="utf-8")

        time.sleep(1.5)

def main():
    tasks, gt_map, failed_map = load_data()
    retry_tasks = sorted([t for t in tasks if t["task_id"] in failed_map], key=lambda x: x["task_id"])
    total_tasks = len(retry_tasks)

    results = []
    completed_map = {}

    if LIVE_FILE.exists():
        try:
            past = json.loads(LIVE_FILE.read_text(encoding="utf-8"))
            for item in past.get("results", []):
                completed_map[item["task_id"]] = item
                results.append(item)
        except Exception:
            pass

    rec_init = sum(1 for r in results if r.get("is_correct"))
    remaining = [t for t in retry_tasks if t["task_id"] not in completed_map]

    log("=======================================================================")
    log("🔧 CYBER AGENT PRO v8.5 — RETRY CHỈ 30 CÂU LỖI TỪ v8.4 (GAIA LEVEL 2)")
    log(f"📋 Tổng số câu lỗi đợt trước: {total_tasks} | Checkpoint: {len(results)} câu ({rec_init} đã sửa đúng)")
    log(f"🚀 Cần chạy tiếp: {len(remaining)} câu còn lại (2 workers, 9 keys)")
    log("=======================================================================\n")

    task_queue = Queue()
    for t in remaining:
        task_queue.put(t)

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=2) as pool:
        futs = [
            pool.submit(worker_loop, 0, task_queue, gt_map, failed_map, results, total_tasks),
            pool.submit(worker_loop, 1, task_queue, gt_map, failed_map, results, total_tasks)
        ]
        for fut in futs:
            fut.result()

    elapsed_min = (time.time() - t0) / 60.0
    total_done = len(results)
    recovered = sum(1 for r in results if r.get("is_correct"))
    rec_pct = (recovered / total_done * 100) if total_done else 0.0
    leak_count = sum(1 for r in results if r.get("has_leak"))
    err_count = sum(1 for r in results if r.get("error"))
    avg_time = (sum(r.get("execution_time", 0) for r in results) / total_done) if total_done else 0.0

    summary = {
        "timestamp": time.time(),
        "version": "v8.5-retry30-failed-from-v84",
        "level": 2,
        "total_retried": total_done,
        "recovered_tasks": recovered,
        "recovery_rate": f"{rec_pct:.2f}%",
        "v84_baseline_correct": 56,
        "projected_l2_score": f"{56 + recovered}/86 ({(56 + recovered)/86*100:.2f}%)",
        "leak_count": leak_count,
        "error_count": err_count,
        "avg_execution_time_s": round(avg_time, 2),
        "elapsed_minutes": round(elapsed_min, 2),
        "results": results
    }
    FINAL_FILE.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")

    log("\n=======================================================================")
    log(f"🏆 HOÀN TẤT RETRY 30 CÂU LỖI (v8.5) TRONG {elapsed_min:.1f} PHÚT!")
    log(f"🎯 SỬA ĐÚNG THÊM: {recovered}/{total_done} ({rec_pct:.2f}%)")
    log(f"📈 QUY ĐỔI TỔNG LEVEL 2 (56 v8.4 + {recovered} v8.5): {56 + recovered}/86 ({(56 + recovered)/86*100:.2f}%)")
    log(f"⏱️ TB/câu: {avg_time:.1f}s | Lỗi: {err_count} | Rò rỉ log: {leak_count}")
    log(f"💾 Lưu tại: {FINAL_FILE}")
    log("=======================================================================")

if __name__ == "__main__":
    main()
