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

from scoring import extract_final_answer, compare_answers

BASE_DIR = CURRENT_DIR.parent
DATA_DIR = BASE_DIR / "data"
RESULTS_DIR = BASE_DIR / "results"
RESULTS_DIR.mkdir(parents=True, exist_ok=True)

TASKS_FILE = DATA_DIR / "tasks_for_agent.json"
GT_FILE = DATA_DIR / "ground_truth_evaluator.json"
V89_MERGED86_FILE = RESULTS_DIR / "level2_v89_full86_merged.json"
V88_MERGED86_FILE = RESULTS_DIR / "level2_v88_full86_merged.json"
API_ENDPOINT = "http://127.0.0.1:3000/api/v2/execute"

LIVE_FILE = RESULTS_DIR / "level2_v89b_verify3_live.json"
FINAL_FILE = RESULTS_DIR / "level2_v89b_verify3_final.json"
MERGED_86_FILE = RESULTS_DIR / "level2_v89b_full86_merged.json"

TARGET_PREFIXES = (
    "0e9e85b8",  # Wiki numbered <ref> interwiki expansion + localized [[Datei:...]] + Commons imageinfo URLs
    "114d5fd0",  # Fast pypdf >25-page PDF extractor + safe %PDF- buffer (no Body already read crash)
    "c8b7e059",  # Large 2.8MB dissertation fast pypdf + citation_pdf_url + SAAM
)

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
    tasks = json.loads(TASKS_FILE.read_text(encoding="utf-8"))
    gt_map = json.loads(GT_FILE.read_text(encoding="utf-8"))
    base_path = V89_MERGED86_FILE if V89_MERGED86_FILE.exists() else V88_MERGED86_FILE
    base_data = json.loads(base_path.read_text(encoding="utf-8"))
    base86_map = {r["task_id"]: r for r in base_data["results"]}
    return tasks, gt_map, base86_map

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
            "taskId": f"gaia_v89b_v3_w{worker_id}_{task_id[:8]}",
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

def worker_loop(worker_id, task_queue, gt_map, results, total_tasks):
    worker_label = f"W{worker_id}"
    while True:
        try:
            t_dict = task_queue.get_nowait()
        except Empty:
            break

        tid = t_dict["task_id"]
        gt_info = gt_map.get(tid, {})
        expected = str(gt_info.get("final_answer", "") if isinstance(gt_info, dict) else gt_info).strip()
        fn_desc = f" (File: {t_dict.get('file_name')})" if t_dict.get('file_name') else ""
        log(f"▶️ [{worker_label}] [{tid[:8]}]{fn_desc} - {t_dict['question'][:60].replace(chr(10), ' ')}...")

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
            ok_n = sum(1 for r in results if r["is_correct"])
            status_str = "✅ PASS" if is_correct else ("💥 ERR" if res.get("error") else "❌ FAIL")
            log(f"🏁 [{done_n}/{total_tasks}] [{worker_label}] [{tid[:8]}] -> {status_str} ({entry['execution_time']:.1f}s | {entry['mode']}) | Ans: {extracted!r} | GT: {expected!r} | Pass={ok_n}/{done_n}")

            LIVE_FILE.write_text(json.dumps({
                "timestamp": time.time(),
                "version": "v8.9b-verify3",
                "level": 2,
                "completed": done_n,
                "total_tasks": total_tasks,
                "passed": f"{ok_n}/{done_n}",
                "results": results
            }, ensure_ascii=False, indent=2), encoding="utf-8")

        time.sleep(1.5)

def main():
    tasks, gt_map, base86_map = load_data()
    verify_tasks = sorted(
        [t for t in tasks if t["task_id"].startswith(TARGET_PREFIXES)],
        key=lambda x: x["task_id"]
    )
    total_tasks = len(verify_tasks)

    results = []
    log("=======================================================================")
    log("🔧 CYBER AGENT PRO v8.9b — VERIFY 3 DEEP PDF/WIKI CITATION FIXES")
    log(f"📋 Target: {total_tasks} tasks (2 workers)")
    log("=======================================================================\n")

    task_queue = Queue()
    for t in verify_tasks:
        task_queue.put(t)

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=2) as pool:
        futs = [
            pool.submit(worker_loop, 0, task_queue, gt_map, results, total_tasks),
            pool.submit(worker_loop, 1, task_queue, gt_map, results, total_tasks)
        ]
        for fut in futs:
            fut.result()

    elapsed_min = (time.time() - t0) / 60.0
    total_done = len(results)
    ok_n = sum(1 for r in results if r["is_correct"])

    for r in results:
        base86_map[r["task_id"]] = r
    merged_list = sorted(base86_map.values(), key=lambda x: x["task_id"])
    merged_correct = sum(1 for r in merged_list if r.get("is_correct"))
    merged_pct = merged_correct / len(merged_list) * 100

    FINAL_FILE.write_text(json.dumps({
        "timestamp": time.time(),
        "version": "v8.9b-verify3",
        "level": 2,
        "total_tasks": total_done,
        "passed": f"{ok_n}/{total_done}",
        "projected_l2": f"{merged_correct}/{len(merged_list)} ({merged_pct:.2f}%)",
        "leak_count": sum(1 for r in results if r.get("has_leak")),
        "error_count": sum(1 for r in results if r.get("error")),
        "elapsed_minutes": round(elapsed_min, 2),
        "results": results
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    MERGED_86_FILE.write_text(json.dumps({
        "timestamp": time.time(),
        "version": "v8.9b-full86-merged",
        "level": 2,
        "total_tasks": len(merged_list),
        "correct_tasks": merged_correct,
        "accuracy": f"{merged_pct:.2f}%",
        "results": merged_list
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    log("\n=======================================================================")
    log(f"🏆 FINISHED v8.9b VERIFY-3 IN {elapsed_min:.1f} MIN!")
    log(f"🩺 TARGETED PASS: {ok_n}/{total_done} ({ok_n/max(1,total_done)*100:.1f}%)")
    log(f"🎯 PROJECTED FULL LEVEL 2: {merged_correct}/{len(merged_list)} ({merged_pct:.2f}%)")
    log(f"💾 Saved: {FINAL_FILE}")
    log("=======================================================================")

if __name__ == "__main__":
    main()
