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
RESULTS_DIR = BASE_DIR / "results"
RESULTS_DIR.mkdir(parents=True, exist_ok=True)

TASKS_FILE = DATA_DIR / "tasks_for_agent.json"
GT_FILE = DATA_DIR / "ground_truth_evaluator.json"
API_ENDPOINT = "http://127.0.0.1:3000/api/v2/execute"

# 14 Target Tasks for Phase 4 Acceptance Gate:
# Group 1: 8 Failed Mini-Test Tasks
# Group 2: 6 Regressed Tasks from Run 1 -> Run 2
TARGET_TASKS = [
    # 8 Failed Mini-Test Tasks
    {"short_id": "7673d772", "name": "SEARCH_ARTIFACT & Rule 701 deleted word", "group": "FAILED_MINI_TEST"},
    {"short_id": "b816bfce", "name": "Online PDF Reader & Emily Midkiff article", "group": "FAILED_MINI_TEST"},
    {"short_id": "5188369a", "name": "Anti-403 Web Retrieval & Merriam-Webster", "group": "FAILED_MINI_TEST"},
    {"short_id": "65afbc8a", "name": "Excel Theme Color & Pathfinding Map", "group": "FAILED_MINI_TEST"},
    {"short_id": "a1e91b78", "name": "YouTube Video & Bird Count", "group": "FAILED_MINI_TEST"},
    {"short_id": "cca530fc", "name": "Chess Vision Grounding & Black Move", "group": "FAILED_MINI_TEST"},
    {"short_id": "e142056d", "name": "Probability & Bob Minimax 30 Coins", "group": "FAILED_MINI_TEST"},
    {"short_id": "3f57289b", "name": "Yankees 1977 Walks Leader At Bats", "group": "FAILED_MINI_TEST"},
    
    # 6 Regressed Tasks
    {"short_id": "1f975693", "name": "Audio Whisper STT & Homework.mp3", "group": "REGRESSED_TASK"},
    {"short_id": "cffe0e32", "name": "Consensus Bypass & Secret Santa Fred", "group": "REGRESSED_TASK"},
    {"short_id": "50ad0280", "name": "Cipher & Natural Word Spacing", "group": "REGRESSED_TASK"},
    {"short_id": "99c9cc74", "name": "Preserve Verbatim Descriptive Adjectives", "group": "REGRESSED_TASK"},
    {"short_id": "840bfca7", "name": "NASA Grant Number Extraction", "group": "REGRESSED_TASK"},
    {"short_id": "8e867cd7", "name": "Counting & Precision Aggregation", "group": "REGRESSED_TASK"}
]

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
    with open(GT_FILE, "r", encoding="utf-8") as f:
        gt_map = json.load(f)

    loaded = []
    for meta in TARGET_TASKS:
        sid = meta["short_id"]
        matched = [t for t in tasks if t["task_id"].startswith(sid)]
        if matched:
            t = dict(matched[0])
            t["meta"] = meta
            fn = t.get("file_name")
            if fn:
                att_path = DATA_DIR / "attachments" / fn
                if att_path.exists():
                    t["attachment_path"] = str(att_path)
            loaded.append(t)
        else:
            print(f"⚠️ Warning: Task with short_id {sid} not found in {TASKS_FILE}")
    return loaded, gt_map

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

def run_task(task_dict, timeout=600):
    task_id = task_dict["task_id"]
    level = task_dict.get("level", 1)
    prompt = build_prompt(task_dict)

    payload = {
        "task": prompt,
        "useCache": False,
        "useGrounding": False,
        "context": {
            "taskId": f"gate14_{task_id[:8]}",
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

def main():
    print("=======================================================================")
    print("🏛️ PHASE 4 ACCEPTANCE GATE: 14 TASKS EVALUATION")
    print("   Target: >= 9/14 PASS (>= 64.3%) with >= 5/6 regressed tasks returning to PASS")
    print("=======================================================================\n")

    tasks, gt_map = load_data()
    print(f"Loaded {len(tasks)} / 14 tasks.\n")

    results = []
    correct_count = 0
    regressed_correct = 0
    regressed_total = 0

    for idx, t in enumerate(tasks, 1):
        tid = t["task_id"]
        short_id = tid[:8]
        meta = t["meta"]
        gt_info = gt_map.get(tid, {})
        expected = gt_info.get("final_answer", "")
        fn = t.get("file_name", "None")
        group = meta["group"]

        print(f"[{idx}/14] Running Task {short_id} ({meta['name']})...")
        print(f"       Group: {group} | File: {fn}")
        print(f"       Expected: {expected}")

        res = run_task(t, timeout=600)
        dt = res["execution_time"]
        raw = res["raw_output"]
        extracted = extract_final_answer(raw)
        is_correct = compare_answers(extracted, expected) if extracted is not None else False

        if group == "REGRESSED_TASK":
            regressed_total += 1
            if is_correct:
                regressed_correct += 1

        if is_correct:
            correct_count += 1
            status_symbol = "✅ PASS"
        else:
            status_symbol = "❌ FAIL"

        print(f"       Extracted: '{extracted}' | Result: {status_symbol} ({dt:.1f}s)")
        print("-" * 70)

        results.append({
            "task_id": tid,
            "short_id": short_id,
            "group": group,
            "name": meta["name"],
            "question": t["question"],
            "expected": expected,
            "extracted": extracted,
            "is_correct": is_correct,
            "execution_time": dt,
            "error": res["error"],
            "raw_output": raw
        })

    # Save results
    out_file = RESULTS_DIR / "phase4_gate14_results.json"
    with open(out_file, "w", encoding="utf-8") as f:
        json.dump({
            "timestamp": time.time(),
            "total": len(tasks),
            "correct": correct_count,
            "score_percent": (correct_count / len(tasks)) * 100 if tasks else 0,
            "regressed_correct": regressed_correct,
            "regressed_total": regressed_total,
            "results": results
        }, f, indent=2, ensure_ascii=False)

    print("\n=======================================================================")
    print(f"🏁 PHASE 4 GATE RESULTS: {correct_count}/{len(tasks)} PASS ({(correct_count/len(tasks))*100:.1f}%)")
    print(f"   Regressed Tasks Fixed: {regressed_correct}/{regressed_total}")
    gate_passed = correct_count >= 9 and regressed_correct >= 5
    if gate_passed:
        print("🎉 ACCEPTANCE GATE PASSED! Ready for full 53 benchmark.")
    else:
        print("⚠️ ACCEPTANCE GATE NOT MET. Need additional inspection.")
    print(f"Saved results to: {out_file}")
    print("=======================================================================")

if __name__ == "__main__":
    main()
