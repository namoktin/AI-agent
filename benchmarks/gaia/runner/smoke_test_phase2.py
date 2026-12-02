import os
import sys
sys.stdout.reconfigure(line_buffering=True)
import json
import time
import urllib.request
from pathlib import Path

# Add runner dir to path to use scoring.py
CURRENT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CURRENT_DIR))

from scoring import extract_final_answer, compare_answers

BASE_DIR = CURRENT_DIR.parent
DATA_DIR = BASE_DIR / "data"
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

def run_task(task_dict, timeout=500):
    task_id = task_dict["task_id"]
    level = task_dict["level"]
    question = task_dict["question"]
    attachment_path = task_dict.get("attachment_path")
    file_name = task_dict.get("file_name")

    prompt_parts = [SYSTEM_INSTRUCTION, "\n--- TASK QUESTION ---", question]
    if attachment_path and Path(attachment_path).exists():
        prompt_parts.append(f"\nAttachment file: {file_name}\nFile location on disk: {attachment_path}\nYou can inspect, read, or process this file using your available tools.")

    full_prompt = "\n\n".join(prompt_parts)

    payload = {
        "task": full_prompt,
        "useCache": False,
        "useGrounding": False,
        "context": {
            "taskId": f"smoke_phase2_{task_id[:8]}",
            "benchmark": "GAIA",
            "level": level,
            "attachment": attachment_path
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
                "data": data,
                "error": None
            }
    except Exception as e:
        dt = time.time() - t0
        return {
            "status": "error",
            "execution_time": dt,
            "raw_output": "",
            "data": {},
            "error": str(e)
        }

def main():
    print("=======================================================================")
    print("🧪 PHASE 2 SMOKE TEST — 4 MULTIMODAL & REAL-WORLD TASKS")
    print("Testing Audio, Vision, Video & Web Synthesis Pipelines")
    print("=======================================================================\n")

    tasks, task_map, gt_map = load_data()
    test_cases = [
        ("T2", "1f975693", "Audio Transcription & Reasoning (Homework.mp3)", "132, 133, 134, 197, 245"),
        ("T3", "cca530fc", "Vision Perception & Chess Algebraic Move (PNG)", "Rd5"),
        ("T7", "05407167", "Real-world Technical Web/Archive Fact-checking", "Format Document"),
        ("T8", "9d191bce", "Video Perception & Multimodal Transcript (YouTube)", "Extremely")
    ]

    results = []
    for test_name, prefix, desc, expected in test_cases:
        target_task = None
        for tid, t in task_map.items():
            if tid.startswith(prefix):
                target_task = t
                break

        if not target_task:
            print(f"❌ Could not find task with prefix {prefix}")
            continue

        print(f"-----------------------------------------------------------------------")
        print(f"🚀 Running [{test_name}] ({prefix}) - {desc}")
        print(f"   Question: {target_task['question'][:75]}...")
        print(f"   Expected: '{expected}'")

        res = run_task(target_task)
        dt = res["execution_time"]
        raw = res["raw_output"]
        extracted = extract_final_answer(raw) if raw else ""
        is_pass = compare_answers(extracted, expected)

        # Check for tool leaks
        has_leak = any(leak_kw in raw for leak_kw in ["Download successful", "shape (", "Duration:", "Values must be"])
        
        status_icon = "✅ PASS" if is_pass else "❌ FAIL"
        print(f"   Status: {status_icon} ({dt:.1f}s)")
        print(f"   Raw Extracted: '{extracted}'")
        print(f"   Tool Leak Detected in Output: {'YES (LEAK!)' if has_leak else 'NO (CLEAN)'}")

        results.append({
            "test": test_name,
            "prefix": prefix,
            "desc": desc,
            "expected": expected,
            "extracted": extracted,
            "is_pass": is_pass,
            "execution_time": dt,
            "has_leak": has_leak
        })

    print("\n=======================================================================")
    print("📊 PHASE 2 SMOKE TEST SUMMARY")
    print("=======================================================================")
    passed_count = sum(1 for r in results if r["is_pass"])
    print(f"Result: {passed_count}/{len(results)} PASSED ({passed_count/len(results)*100:.1f}%)")
    for r in results:
        status = "✅ PASS" if r["is_pass"] else "❌ FAIL"
        print(f"  {r['test']} [{r['prefix']}] {status} ({r['execution_time']:.1f}s) | Extracted: '{r['extracted']}' | Expected: '{r['expected']}'")
    print("=======================================================================\n")

if __name__ == "__main__":
    main()
