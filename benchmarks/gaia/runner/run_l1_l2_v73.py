import os
import sys
sys.stdout.reconfigure(line_buffering=True)
import time
import json
import threading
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

print_lock = threading.Lock()

def log(msg):
    with print_lock:
        print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)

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

def run_single_task(task_dict, worker_id, total_workers=2, timeout=480):
    task_id = task_dict["task_id"]
    level = task_dict["level"]
    prompt = build_prompt(task_dict)

    payload = {
        "task": prompt,
        "useCache": True,
        "useGrounding": False,
        "context": {
            "taskId": f"gaia_v73_l{level}_{task_id[:8]}",
            "benchmark": "GAIA",
            "level": level,
            "attachment": task_dict.get("attachment_path"),
            "workerId": worker_id,
            "totalWorkers": total_workers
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

def run_level_worker(level, worker_id, tasks, gt_map):
    target_tasks = sorted([t for t in tasks if t.get("level") == level and t["task_id"] in gt_map], key=lambda x: x["task_id"])
    total_tasks = len(target_tasks)
    live_file = RESULTS_DIR / f"level{level}_v73_live.json"
    final_file = RESULTS_DIR / f"level{level}_v73_final.json"

    results = []
    completed_map = {}
    correct_count = 0

    if live_file.exists():
        try:
            past = json.loads(live_file.read_text(encoding="utf-8"))
            for item in past.get("results", []):
                completed_map[item["task_id"]] = item
                results.append(item)
                if item.get("is_correct"):
                    correct_count += 1
        except Exception:
            pass

    remaining = [t for t in target_tasks if t["task_id"] not in completed_map]
    key_range_desc = "Keys #1-#4 (Cô lập 100%)" if worker_id == 0 else "Keys #5-#8 (Cô lập 100%)"
    log(f"🚀 [v7.3 Worker L{level} | {key_range_desc}] Khởi động {len(remaining)}/{total_tasks} câu (đã có {len(completed_map)} checkpoint)")

    consecutive_empty = 0
    for offset, t_dict in enumerate(remaining, start=len(completed_map) + 1):
        tid = t_dict["task_id"]
        gt_info = gt_map.get(tid, {})
        expected = str(gt_info.get("final_answer", "") if isinstance(gt_info, dict) else gt_info).strip()

        fn_desc = f" (File: {t_dict.get('file_name')})" if t_dict.get('file_name') else ""
        log(f"▶️ [L{level} {offset}/{total_tasks}] [{tid[:8]}]{fn_desc} - {t_dict['question'][:60].replace(chr(10), ' ')}...")

        res = run_single_task(t_dict, worker_id=worker_id, total_workers=2, timeout=480)
        raw_out = res.get("raw_output", "")
        extracted = extract_final_answer(raw_out) if raw_out else ""

        # Retry on transient empty output (TPM refill window)
        retry_count = 0
        while not extracted.strip() and not res.get("error") and retry_count < 2:
            retry_count += 1
            wait_time = 35 + retry_count * 10
            log(f"⏳ [L{level}] [{tid[:8]}] Trả rỗng -> nghỉ {wait_time}s hồi cửa sổ TPM rồi thử lại #{retry_count}...")
            time.sleep(wait_time)
            res = run_single_task(t_dict, worker_id=worker_id, total_workers=2, timeout=480)
            raw_out = res.get("raw_output", "")
            extracted = extract_final_answer(raw_out) if raw_out else ""

        if not extracted.strip():
            consecutive_empty += 1
        else:
            consecutive_empty = 0

        if consecutive_empty >= 5:
            log(f"🛑 [Worker L{level}] 5 câu liên tiếp trả rỗng (nghi cạn quota ngày). Tự động dừng sớm!")
            break

        time.sleep(2)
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
        results.append(entry)
        if is_correct:
            correct_count += 1

        done_n = len(results)
        pct = correct_count / done_n * 100
        status_str = "✅ PASS" if is_correct else ("💥 ERR" if res.get("error") else "❌ FAIL")
        log(f"🏁 [L{level} {done_n}/{total_tasks}] [{tid[:8]}] -> {status_str} ({entry['execution_time']:.1f}s | {entry['mode']}) | Ans: {extracted!r} | GT: {expected!r} | L{level}: {correct_count}/{done_n} ({pct:.1f}%)")

        live_file.write_text(json.dumps({
            "timestamp": time.time(),
            "level": level,
            "completed": done_n,
            "total_tasks": total_tasks,
            "correct_tasks": correct_count,
            "accuracy": f"{pct:.2f}%",
            "results": results
        }, ensure_ascii=False, indent=2), encoding="utf-8")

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
    final_file.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"\n🏆 HOÀN TẤT WORKER LEVEL {level} (v7.3 MUSE): {correct_count}/{total_done} ({final_pct:.2f}%) | Avg: {avg_time:.1f}s | Leak: {leak_count}/{total_done}\n")
    return summary

def main():
    tasks, gt_map = load_data()
    log("=======================================================================")
    log("🏛️ CYBER AGENT PRO v7.3 (MUSE ULTRA) — PARALLEL BENCHMARK L1 & L2")
    log("⚙️ 2 Dedicated Workers: L1 (Worker 0, Keys 1-4) | L2 (Worker 1, Keys 5-8, Cô lập 100%)")
    log("🧠 9 Gemini Keys: Multimodal Turn 0 + Zero-Impedance Sandbox + OpenAlex/Wiki + Fast Synthesis")
    log("=======================================================================\n")

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(run_level_worker, 1, 0, tasks, gt_map)
        f2 = pool.submit(run_level_worker, 2, 1, tasks, gt_map)
        s1 = f1.result()
        s2 = f2.result()

    elapsed_min = (time.time() - t0) / 60.0
    tot_c = s1["correct_tasks"] + s2["correct_tasks"]
    tot_n = s1["total_tasks"] + s2["total_tasks"]
    tot_leaks = s1["leak_count"] + s2["leak_count"]

    log("\n=======================================================================")
    log(f"🎯 TỔNG KẾT FULL GAIA LEVEL 1 & 2 v7.3 — HOÀN TẤT TRONG {elapsed_min:.1f} PHÚT")
    log(f"  • Level 1: {s1['correct_tasks']}/{s1['total_tasks']} ({s1['accuracy']}) | Avg: {s1['avg_execution_time']}s | Leak: {s1['leak_count']}")
    log(f"  • Level 2: {s2['correct_tasks']}/{s2['total_tasks']} ({s2['accuracy']}) | Avg: {s2['avg_execution_time']}s | Leak: {s2['leak_count']}")
    log(f"  • TỔNG 2 LEVEL: {tot_c}/{tot_n} ({tot_c/tot_n*100:.2f}%) | Tool Leak: {tot_leaks}/{tot_n}")
    log("=======================================================================\n")

if __name__ == "__main__":
    main()
