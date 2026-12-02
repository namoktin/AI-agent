import os
import sys
sys.stdout.reconfigure(line_buffering=True)
import time
import json
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
import urllib.request
from pathlib import Path

# Add runner directory to sys.path for scoring
CURRENT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CURRENT_DIR))

from scoring import extract_final_answer, compare_answers

BASE_DIR = CURRENT_DIR.parent
DATA_DIR = BASE_DIR / "data"
RESULTS_DIR = BASE_DIR / "results"
RESULTS_DIR.mkdir(parents=True, exist_ok=True)

TASKS_FILE = DATA_DIR / "tasks_for_agent.json"
GT_FILE = DATA_DIR / "ground_truth_evaluator.json"
API_ENDPOINT = "http://127.0.0.1:3000/api/v2/execute"

SYSTEM_INSTRUCTION = """You are a general AI assistant. Solve the task using available tools, resources, and capabilities. You may browse the web, inspect files, process data, execute code, and use other available tools as needed.

Carefully complete the requested task. Your final answer must end with:

FINAL ANSWER: [YOUR ANSWER]

The final answer should be a number, a few words, or a comma-separated list of numbers and/or strings, depending on the question.

For numerical answers, do not include units, currency symbols, commas as thousands separators, or percent signs unless explicitly requested.

For string answers, use the shortest unambiguous answer, without unnecessary articles or explanations.

Do not invent information. If you cannot solve the task, report that honestly.

Do not put additional content after the FINAL ANSWER line."""

def load_data():
    with open(TASKS_FILE, "r", encoding="utf-8") as f:
        tasks = json.load(f)
    task_map = {t["task_id"]: t for t in tasks}

    with open(GT_FILE, "r", encoding="utf-8") as f:
        gt_map = json.load(f)

    return tasks, task_map, gt_map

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

def run_single_task(task_dict, timeout=600):
    task_id = task_dict["task_id"]
    level = task_dict["level"]
    prompt = build_prompt(task_dict)

    payload = {
        "task": prompt,
        "useCache": True,
        "useGrounding": False,
        "context": {
            "taskId": f"gaia_l1_{task_id[:8]}",
            "benchmark": "GAIA",
            "level": level,
            "attachment": task_dict.get("attachment_path")
        }
    }

    req_data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        API_ENDPOINT,
        data=req_data,
        headers={"Content-Type": "application/json"}
    )

    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            dt = time.time() - t0
            raw_output = data.get("result", "")
            return {
                "status": "completed",
                "execution_time": dt,
                "raw_output": raw_output,
                "error": None
            }
    except Exception as e:
        dt = time.time() - t0
        return {
            "status": "error",
            "execution_time": dt,
            "raw_output": "",
            "error": str(e)
        }

def main(max_workers=2):
    print("=======================================================================")
    print("🏛️ CYBER AGENT PRO — FULL GAIA LEVEL 1 BENCHMARK EVALUATION")
    print(f"⚙️ Workers: {max_workers} | Strict Raw Output Scoring | Zero Blacklists")
    print("=======================================================================\n")

    tasks, task_map, gt_map = load_data()

    # Filter all Level 1 tasks present in ground truth
    l1_tasks = sorted([t for t in tasks if t.get("level") == 1 and t["task_id"] in gt_map], key=lambda x: x["task_id"])
    total_tasks = len(l1_tasks)
    print(f"📋 Tổng số câu hỏi Level 1: {total_tasks}\n")

    live_file = RESULTS_DIR / "level1_evaluation_live.json"
    final_file = RESULTS_DIR / "level1_evaluation_final.json"

    results = []
    completed_map = {}
    correct_count = 0
    lock = threading.Lock()

    # Resume from checkpoint if exists
    if live_file.exists():
        try:
            with open(live_file, "r", encoding="utf-8") as f:
                past_data = json.load(f)
                for item in past_data.get("results", []):
                    tid = item["task_id"]
                    completed_map[tid] = item
                    results.append(item)
                    if item.get("is_correct"):
                        correct_count += 1
            if completed_map:
                print(f"🔄 Đã khôi phục checkpoint: {len(completed_map)}/{total_tasks} câu đã hoàn tất.")
                print(f"   Độ chính xác hiện tại: {correct_count}/{len(completed_map)} ({correct_count/len(completed_map)*100:.1f}%)\n")
        except Exception as e:
            print(f"⚠️ Không thể đọc checkpoint live: {e}")

    remaining_tasks = [t for t in l1_tasks if t["task_id"] not in completed_map]
    print(f"🚀 Bắt đầu thực thi {len(remaining_tasks)} câu còn lại với {max_workers} luồng song song...\n")

    def worker_job(item):
        nonlocal correct_count
        idx, t_dict = item
        tid = t_dict["task_id"]
        gt_info = gt_map.get(tid, {})
        expected_ans = str(gt_info.get("final_answer", "")).strip()

        print(f"▶️ [Bắt đầu {idx+1}/{total_tasks}] [{tid[:8]}] - {t_dict['question'][:65]}...", flush=True)

        res = run_single_task(t_dict)
        dt = res["execution_time"]
        raw = res["raw_output"]

        # Strict extraction and scoring
        extracted = extract_final_answer(raw) if raw else ""
        is_pass = compare_answers(extracted, expected_ans) if extracted else False

        # Leak detection check
        has_leak = any(leak_kw in raw for leak_kw in ["Download successful", "shape (", "Duration:", "Values must be"])

        with lock:
            if is_pass:
                correct_count += 1
            cur_completed = len(results) + 1
            pct = (correct_count / cur_completed) * 100

            status_icon = "✅ PASS" if is_pass else "❌ FAIL"
            leak_str = "⚠️ LEAK!" if has_leak else "CLEAN"

            print(f"-----------------------------------------------------------------------")
            print(f"🏁 [{cur_completed}/{total_tasks}] Task [{tid[:8]}] -> {status_icon} ({dt:.1f}s)")
            print(f"   Extracted: '{extracted}' | Expected: '{expected_ans}'")
            print(f"   Tool Leak: {leak_str}")
            print(f"📊 TIẾN ĐỘ LEVEL 1: {correct_count}/{cur_completed} ({pct:.1f}%)")
            print(f"-----------------------------------------------------------------------\n", flush=True)

            res_entry = {
                "task_id": tid,
                "level": 1,
                "question": t_dict["question"],
                "file_name": t_dict.get("file_name"),
                "expected": expected_ans,
                "extracted": extracted,
                "is_correct": is_pass,
                "has_leak": has_leak,
                "execution_time": dt,
                "error": res["error"],
                "raw_output": raw
            }
            results.append(res_entry)

            # Atomic checkpoint write
            with open(live_file, "w", encoding="utf-8") as f:
                json.dump({
                    "timestamp": time.time(),
                    "total_tasks": total_tasks,
                    "completed_tasks": len(results),
                    "correct_tasks": correct_count,
                    "accuracy": f"{pct:.2f}%",
                    "results": results
                }, f, ensure_ascii=False, indent=2)

        return res_entry

    if remaining_tasks:
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = [
                executor.submit(worker_job, (i, t))
                for i, t in enumerate(remaining_tasks, start=len(completed_map))
            ]
            for future in as_completed(futures):
                try:
                    future.result()
                except Exception as e:
                    print(f"⚠️ Worker error: {e}", flush=True)

    # Final summary
    total_completed = len(results)
    final_pct = (correct_count / total_completed * 100) if total_completed > 0 else 0.0

    print("\n=======================================================================")
    print("🏆 HOÀN TẤT ĐÁNH GIÁ GAIA LEVEL 1")
    print("=======================================================================")
    print(f"📌 Tổng câu hỏi: {total_completed}")
    print(f"✅ Số câu đúng: {correct_count}")
    print(f"📊 Độ chính xác: {final_pct:.2f}%")
    leak_count = sum(1 for r in results if r.get("has_leak"))
    print(f"🛡️ Số câu dính Tool Leak: {leak_count}/{total_completed}")
    print("=======================================================================\n")

    with open(final_file, "w", encoding="utf-8") as f:
        json.dump({
            "timestamp": time.time(),
            "total_tasks": total_completed,
            "correct_tasks": correct_count,
            "accuracy": f"{final_pct:.2f}%",
            "leak_count": leak_count,
            "results": results
        }, f, ensure_ascii=False, indent=2)

if __name__ == "__main__":
    workers = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    main(max_workers=workers)
