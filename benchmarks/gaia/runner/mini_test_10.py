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

TARGET_SHORT_IDS = [
    '3f57289b',
    'e1fc63a2',
    '5cfb274c',
    '7673d772',
    'b816bfce',
    '5188369a',
    'e142056d',
    '65afbc8a',
    'a1e91b78',
    'cca530fc'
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

    # Filter to the 10 target tasks
    filtered = []
    for sid in TARGET_SHORT_IDS:
        matched = [t for t in tasks if t["task_id"].startswith(sid)]
        if matched:
            t = matched[0]
            # Add attachment_path if file_name is present
            fn = t.get("file_name")
            if fn:
                att_path = DATA_DIR / "attachments" / fn
                if att_path.exists():
                    t["attachment_path"] = str(att_path)
            filtered.append(t)
    return filtered, gt_map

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

def main():
    print("=======================================================================")
    print("🎯 MINI-TEST GATE: 10 CÂU ĐẠI DIỆN TỪ 29 CÂU TRƯỢT (PHASE 3 VERIFICATION)")
    print("   Tiêu chí vượt qua: Tối thiểu 7/10 câu (70%)")
    print("=======================================================================\n")

    tasks, gt_map = load_data()
    print(f"Tổng số câu test: {len(tasks)}\n")

    results = []
    correct_count = 0

    for idx, t in enumerate(tasks, 1):
        tid = t["task_id"]
        short_id = tid[:8]
        gt_info = gt_map.get(tid, {})
        expected = gt_info.get("final_answer", "")
        fn = t.get("file_name", "None")

        print(f"[{idx}/10] 🚀 Đang chạy câu {short_id} (file: {fn})...")
        t_res = run_task(t)
        dt = t_res["execution_time"]
        raw = t_res["raw_output"]
        err = t_res["error"]

        if err:
            print(f"    ❌ LỖI HỆ THỐNG ({dt:.1f}s): {err}")
            extracted = None
            is_correct = False
        else:
            extracted = extract_final_answer(raw)
            is_correct = compare_answers(extracted, expected)

        if is_correct:
            correct_count += 1
            print(f"    ✅ PASS ({dt:.1f}s) | Extracted: '{extracted}' | Expected: '{expected}'")
        else:
            print(f"    ❌ FAIL ({dt:.1f}s) | Extracted: '{extracted}' | Expected: '{expected}'")

        results.append({
            "task_id": tid,
            "short_id": short_id,
            "file_name": fn,
            "extracted": extracted,
            "expected": expected,
            "is_correct": is_correct,
            "execution_time": dt,
            "raw_output": raw,
            "error": err
        })

        # Save incremental results
        out_file = RESULTS_DIR / "mini_test_10_results.json"
        with open(out_file, "w", encoding="utf-8") as f:
            json.dump({
                "total": len(tasks),
                "completed": len(results),
                "correct": correct_count,
                "score_percent": round(correct_count / len(tasks) * 100, 2),
                "results": results
            }, f, indent=2, ensure_ascii=False)

    print("\n" + "=" * 70)
    print(f"🏁 KẾT QUẢ MINI-TEST GATE: {correct_count}/{len(tasks)} ({correct_count/len(tasks)*100:.1f}%)")
    if correct_count >= 7:
        print("🎉 ĐẠT CHUẨN CỔNG KIỂM DUYỆT (>= 7/10 câu)! Đủ điều kiện chạy full 53 câu Level 1.")
    else:
        print(f"⚠️ CHƯA ĐẠT CHUẨN (Cần 7/10, đạt {correct_count}/10).")
    print("=" * 70)

if __name__ == "__main__":
    main()
