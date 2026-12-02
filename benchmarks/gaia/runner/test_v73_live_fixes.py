import os
import sys
sys.stdout.reconfigure(line_buffering=True)
import time
import json
import urllib.request
from pathlib import Path

CURRENT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CURRENT_DIR))

# STRICT RED LINE 1: scoring.py is imported directly, never modified
from scoring import extract_final_answer, compare_answers

BASE_DIR = CURRENT_DIR.parent
DATA_DIR = BASE_DIR / "data"
TASKS_FILE = DATA_DIR / "tasks_for_agent.json"
GT_FILE = DATA_DIR / "ground_truth_evaluator.json"
API_ENDPOINT = "http://127.0.0.1:3000/api/v2/execute"

TARGET_SHORT_IDS = [
    'b415aba4',  # Level 1 Question -> diamond
]

SYSTEM_INSTRUCTION = """You are a general AI assistant. Solve the task using available tools, resources, and capabilities. You may browse the web, inspect files, process data, execute code, and use other available tools as needed.

Carefully complete the requested task. Your final answer must end with:

FINAL ANSWER: [YOUR ANSWER]

The final answer should be a number, a few words, or a comma-separated list of numbers and/or strings, depending on the question.

For numerical answers, do not include units, currency symbols, commas as thousands separators, or percent signs unless explicitly requested.

For string answers, use the shortest unambiguous answer, without unnecessary articles or explanations.

Do not invent information. If you cannot solve the task, report that honestly.

Do not put additional content after the FINAL ANSWER line."""

def load_targets():
    with open(TASKS_FILE, "r", encoding="utf-8") as f:
        tasks = json.load(f)
    with open(GT_FILE, "r", encoding="utf-8") as f:
        gt_map = json.load(f)

    target_tasks = []
    for sid in TARGET_SHORT_IDS:
        matched = [t for t in tasks if t["task_id"].startswith(sid)]
        if matched:
            t = matched[0]
            fn = t.get("file_name")
            if fn:
                att_path = DATA_DIR / "attachments" / fn
                if att_path.exists():
                    t["attachment_path"] = str(att_path)
            target_tasks.append(t)
    return target_tasks, gt_map

def run_single_task(task_dict, timeout=450):
    task_id = task_dict["task_id"]
    level = task_dict.get("level", 1)
    question = task_dict["question"]
    attachment_path = task_dict.get("attachment_path")
    file_name = task_dict.get("file_name")

    prompt_parts = [SYSTEM_INSTRUCTION, "\n--- TASK QUESTION ---", question]
    if attachment_path and Path(attachment_path).exists():
        prompt_parts.append(
            f"\nAttachment file: {file_name}\nFile location on disk: {attachment_path}\n"
            f"You can inspect, read, or process this file using your available tools."
        )
    prompt = "\n\n".join(prompt_parts)

    payload = {
        "task": prompt,
        "useCache": False,
        "useGrounding": False,
        "context": {
            "taskId": f"gaia_l{level}_{task_id[:8]}",
            "benchmark": "GAIA",
            "level": level,
            "attachment": attachment_path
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
            elapsed = time.time() - t0
            res_val = data.get("result")
            if isinstance(res_val, str):
                raw_output = res_val
            elif isinstance(res_val, dict):
                raw_output = res_val.get("answer", "") or res_val.get("result", "") or str(res_val)
            else:
                raw_output = data.get("answer", "") or str(res_val or "")
            return {
                "success": True,
                "elapsed": elapsed,
                "raw_output": raw_output,
                "error": None
            }
    except Exception as e:
        elapsed = time.time() - t0
        return {
            "success": False,
            "elapsed": elapsed,
            "raw_output": "",
            "error": str(e)
        }

def main():
    print("=" * 65)
    print("🎯 VERIFYING v7.3 LATENT BUG FIXES ON GAIA TASKS")
    print("=" * 65)

    targets, gt_map = load_targets()
    print(f"Loaded {len(targets)} target tasks to verify.\n")

    results = []
    for i, t in enumerate(targets, 1):
        tid = t["task_id"]
        sid = tid[:8]
        fn = t.get("file_name", "None")
        gt_val = gt_map.get(tid, "")
        expected = gt_val.get("final_answer", "") if isinstance(gt_val, dict) else gt_val
        print(f"[{i}/{len(targets)}] Running Task {sid} (File: {fn})...")
        print(f"   Question: {t['question'][:80]}...")
        print(f"   Expected: {expected}")

        res = run_single_task(t, timeout=450)
        if res["success"]:
            extracted = extract_final_answer(res["raw_output"])
            is_correct = compare_answers(extracted, expected)
            print(f"   ⏱️ Elapsed: {res['elapsed']:.1f}s")
            print(f"   Extracted: '{extracted}'")
            print(f"   Raw answer: {res['raw_output'][:200]}...")
            print(f"   Correct?   {'✅ YES' if is_correct else '❌ NO'}\n")
            results.append({
                "task_id": tid,
                "short_id": sid,
                "expected": expected,
                "extracted": extracted,
                "is_correct": is_correct,
                "elapsed": res["elapsed"]
            })
        else:
            print(f"   ❌ Execution failed: {res['error']}\n")
            results.append({
                "task_id": tid,
                "short_id": sid,
                "expected": expected,
                "extracted": "",
                "is_correct": False,
                "error": res["error"],
                "elapsed": res["elapsed"]
            })

    print("=" * 65)
    correct_count = sum(1 for r in results if r.get("is_correct"))
    print(f"🏁 RESULTS: {correct_count}/{len(results)} tasks PASSED")
    print("=" * 65)

if __name__ == "__main__":
    main()
