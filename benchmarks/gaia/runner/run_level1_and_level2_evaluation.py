import os
import sys
sys.stdout.reconfigure(line_buffering=True)
import time
import json
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
import urllib.request
from pathlib import Path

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

LEAK_PATTERNS = [
    "Calling tool:", "Tool Output:", "tool_calls", "functionCall", "functionResponse",
    "[TOOL RESULT:", "DỮ LIỆU THỰC CHỨNG THU THẬP TỪ CÔNG CỤ"
]

def load_data():
    with open(TASKS_FILE, "r", encoding="utf-8") as f:
        tasks = json.load(f)
    with open(GT_FILE, "r", encoding="utf-8") as f:
        gt_map = json.load(f)
    return tasks, gt_map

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

def run_single_task(task_dict, timeout=360):
    task_id = task_dict["task_id"]
    level = task_dict["level"]
    prompt = build_prompt(task_dict)

    payload = {
        "task": prompt,
        "useCache": True,
        "useGrounding": False,
        "context": {
            "taskId": f"gaia_l{level}_{task_id[:8]}",
            "benchmark": "GAIA",
            "level": level,
            "attachment": task_dict.get("attachment_path")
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
            return {
                "status": "completed",
                "execution_time": dt,
                "raw_output": data.get("result", ""),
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

def evaluate_level(level, tasks, gt_map, live_name, final_name, max_workers=2):
    target_tasks = sorted([t for t in tasks if t.get("level") == level and t["task_id"] in gt_map], key=lambda x: x["task_id"])
    total_tasks = len(target_tasks)
    print("\n=======================================================================")
    print(f"🏛️ CYBER AGENT PRO v5.9 — FULL GAIA LEVEL {level} EVALUATION ({total_tasks} TASKS)")
    print(f"⚙️ Workers: {max_workers} | Strict Raw Output Scoring | Adaptive Loop ($0)")
    print("=======================================================================\n")

    live_file = RESULTS_DIR / live_name
    final_file = RESULTS_DIR / final_name

    results = []
    completed_map = {}
    correct_count = 0
    lock = threading.Lock()

    if live_file.exists():
        try:
            with open(live_file, "r", encoding="utf-8") as f:
                past = json.load(f)
                for item in past.get("results", []):
                    completed_map[item["task_id"]] = item
                    results.append(item)
                    if item.get("is_correct"):
                        correct_count += 1
            if completed_map:
                print(f"🔄 Resumed checkpoint: {len(completed_map)}/{total_tasks} completed ({correct_count} correct)\n")
        except Exception as e:
            print(f"⚠️ Could not read checkpoint: {e}")

    remaining = [t for t in target_tasks if t["task_id"] not in completed_map]
    print(f"🚀 Running {len(remaining)} Level {level} tasks with {max_workers} workers...\n")

    def worker_job(item):
        nonlocal correct_count
        idx, t_dict = item
        tid = t_dict["task_id"]
        gt_info = gt_map.get(tid, {})
        expected = str(gt_info.get("final_answer", "") if isinstance(gt_info, dict) else gt_info).strip()

        print(f"▶️ [L{level} {idx+1}/{total_tasks}] [{tid[:8]}] - {t_dict['question'][:60].replace(chr(10), ' ')}...", flush=True)
        res = run_single_task(t_dict)
        raw_out = res.get("raw_output", "")
        extracted = extract_final_answer(raw_out) if raw_out else ""
        is_correct = compare_answers(extracted, expected)
        has_leak = any(p in raw_out for p in LEAK_PATTERNS)

        entry = {
            "task_id": tid,
            "level": level,
            "question": t_dict["question"],
            "file_name": t_dict.get("file_name", ""),
            "expected": expected,
            "extracted": extracted,
            "is_correct": is_correct,
            "has_leak": has_leak,
            "mode": res.get("mode", "unknown"),
            "agent_calls": res.get("agent_calls", 0),
            "execution_time": res.get("execution_time", 0.0),
            "error": res.get("error"),
            "raw_output": raw_out
        }

        with lock:
            results.append(entry)
            if is_correct:
                correct_count += 1
            done_n = len(results)
            pct = correct_count / done_n * 100
            status_str = "✅ PASS" if is_correct else ("💥 ERR" if res.get("error") else "❌ FAIL")
            print(f"🏁 [L{level} {done_n}/{total_tasks}] [{tid[:8]}] -> {status_str} ({entry['execution_time']:.1f}s | {entry['mode']}) | Ans: {extracted!r} | GT: {expected!r} | Acc: {correct_count}/{done_n} ({pct:.1f}%)", flush=True)

            with open(live_file, "w", encoding="utf-8") as lf:
                json.dump({
                    "timestamp": time.time(),
                    "level": level,
                    "completed": done_n,
                    "total_tasks": total_tasks,
                    "correct_tasks": correct_count,
                    "accuracy": f"{pct:.2f}%",
                    "results": results
                }, lf, ensure_ascii=False, indent=2)

    if remaining:
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = [executor.submit(worker_job, (i, t)) for i, t in enumerate(remaining, start=len(completed_map))]
            for fut in as_completed(futures):
                try:
                    fut.result()
                except Exception as e:
                    print(f"⚠️ Worker exception: {e}", flush=True)

    total_done = len(results)
    final_pct = (correct_count / total_done * 100) if total_done else 0.0
    leak_count = sum(1 for r in results if r.get("has_leak"))
    avg_time = (sum(r.get("execution_time", 0) for r in results) / total_done) if total_done else 0.0

    summary = {
        "timestamp": time.time(),
        "level": level,
        "total_tasks": total_done,
        "correct_tasks": correct_count,
        "accuracy": f"{final_pct:.2f}%",
        "leak_count": leak_count,
        "avg_execution_time": round(avg_time, 2),
        "results": results
    }
    with open(final_file, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    print("\n=======================================================================")
    print(f"🏆 HOÀN TẤT GAIA LEVEL {level}: {correct_count}/{total_done} ({final_pct:.2f}%) | Avg: {avg_time:.1f}s | Leak: {leak_count}/{total_done}")
    print("=======================================================================\n")
    return summary

def main():
    workers = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    tasks, gt_map = load_data()
    l1_sum = evaluate_level(1, tasks, gt_map, "level1_evaluation_run4_live.json", "level1_evaluation_run4_v59.json", max_workers=workers)
    # Also update canonical level1_evaluation_final.json
    with open(RESULTS_DIR / "level1_evaluation_final.json", "w", encoding="utf-8") as f:
        json.dump(l1_sum, f, ensure_ascii=False, indent=2)

    l2_sum = evaluate_level(2, tasks, gt_map, "level2_evaluation_run1_live.json", "level2_evaluation_run1_v59.json", max_workers=workers)

    print("\n=======================================================================")
    print("🎯 TỔNG KẾT FULL GAIA LEVEL 1 + LEVEL 2 (CYBER AGENT PRO v5.9 — $0 FREE)")
    print(f"  • Level 1: {l1_sum['correct_tasks']}/{l1_sum['total_tasks']} ({l1_sum['accuracy']}) | Avg: {l1_sum['avg_execution_time']}s")
    print(f"  • Level 2: {l2_sum['correct_tasks']}/{l2_sum['total_tasks']} ({l2_sum['accuracy']}) | Avg: {l2_sum['avg_execution_time']}s")
    tot_c = l1_sum['correct_tasks'] + l2_sum['correct_tasks']
    tot_n = l1_sum['total_tasks'] + l2_sum['total_tasks']
    print(f"  • TỔNG L1+L2: {tot_c}/{tot_n} ({tot_c/tot_n*100:.2f}%)")
    print("=======================================================================\n")

if __name__ == "__main__":
    main()
