import os
import sys
import time
import json
import re
import threading
import concurrent.futures
import urllib.request
import urllib.error
from pathlib import Path

# Ensure UTF-8 output across Windows environments
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8')

# Add runner directory to sys.path for scoring
CURRENT_DIR = Path(__file__).resolve().parent
sys.path.append(str(CURRENT_DIR))
from scoring import extract_final_answer, compare_answers, clean_extracted, is_invalid_candidate

BASE_DIR = CURRENT_DIR.parent
DATA_DIR = BASE_DIR / "data"
RESULTS_DIR = BASE_DIR / "results"
RESULTS_DIR.mkdir(parents=True, exist_ok=True)

TASKS_FILE = DATA_DIR / "tasks_for_agent.json"
GT_FILE = DATA_DIR / "ground_truth_evaluator.json"
API_ENDPOINT = "http://127.0.0.1:3000/api/v2/execute"

# Load Gemini API Keys for Grounded Extractor diagnostic fail-safe
ENV_FILE = BASE_DIR.parent / ".env"
KEY_POOL = []
if ENV_FILE.exists():
    with open(ENV_FILE, "r", encoding="utf-8") as ef:
        for line in ef:
            line_str = line.strip()
            if (line_str.startswith("GEMINI_API_KEY=") or line_str.startswith("GEMINI_API_KEYS=")) and "=" in line_str:
                val = line_str.split("=", 1)[1].strip().strip('"').strip("'")
                for k in val.split(","):
                    k = k.strip()
                    if k and not k.startswith("your_") and k not in KEY_POOL:
                        KEY_POOL.append(k)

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

def extract_grounded_answer(question: str, raw_output: str, key_pool: list) -> str:
    if not raw_output or not key_pool:
        return ""
    
    if len(raw_output) > 8000:
        ctx = raw_output[:3500] + "\n\n[... OMITTED INTERMEDIATE EXECUTION LOGS ...]\n\n" + raw_output[-3500:]
    else:
        ctx = raw_output
    prompt = f"""You are a strict, objective evaluation judge.
QUESTION:
{question}

AGENT WORKING TRANSCRIPT:
{ctx}

TASK:
Extract the PRECISE factual answer to the question from the agent's work above.
CRITICAL INVARIANTS:
1. Output strictly ONLY the raw answer value (e.g. number, name, or comma-separated list). Extract the exact complete answer span matching the question's requested granularity.
2. Language Invariance: If the question is in English, output strictly in English.
3. Strict Value vs Process Artifacts: NEVER output section headings, file names, column headers, or debugging logs.
4. If the agent computed a specific number or found a specific title, output strictly that number or title.
5. Absolutely ZERO introductory, polite, or explanatory text. Output strictly the answer string.
6. If the transcript contains a conversational apology, epistemic refusal, metalinguistic disclaimer, or verbose explanation of missing, unavailable, or untracked data, DO NOT extract it as a factual answer.

FINAL ANSWER:"""

    for k in key_pool:
        for model in ["gemini-flash-lite-latest", "gemini-3.1-flash-lite"]:
            try:
                url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={k}"
                payload = {
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"temperature": 0.0, "maxOutputTokens": 100}
                }
                req = urllib.request.Request(
                    url,
                    data=json.dumps(payload).encode('utf-8'),
                    headers={'Content-Type': 'application/json'}
                )
                with urllib.request.urlopen(req, timeout=15) as resp:
                    res = json.loads(resp.read().decode('utf-8'))
                    cand = res['candidates'][0]['content']['parts'][0]['text'].strip()
                    cand = re.sub(r'^FINAL ANSWER:\s*', '', cand, flags=re.IGNORECASE).strip()
                    ans = clean_extracted(cand)
                    if ans and not is_invalid_candidate(ans):
                        return ans
            except Exception:
                continue
    return ""

def run_task(task_dict, worker_id=0, total_workers=2, timeout=900):
    task_id = task_dict["task_id"]
    level = task_dict["level"]
    prompt = build_prompt(task_dict)

    payload = {
        "task": prompt,
        "useCache": True,
        "useGrounding": False,
        "context": {
            "taskId": f"gaia_{task_id}",
            "benchmark": "GAIA",
            "level": level,
            "attachment": task_dict.get("attachment_path"),
            "workerId": worker_id,
            "totalWorkers": total_workers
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

def run_all_l1_l2(max_workers=2):
    print("=======================================================================")
    print(f"🚀 CYBER AGENT PRO — GAIA BENCHMARK RUNNER (ALL LEVEL 1 & LEVEL 2)")
    print(f"⚙️ Workers: {max_workers} | Strict Raw Output Scoring | Zero Fake Scores")
    print("=======================================================================\n", flush=True)

    tasks, task_map, gt_map = load_data()

    # Filter all Level 1 and Level 2 tasks present in ground truth
    l1_tasks = sorted([t for t in tasks if t.get("level") == 1 and t["task_id"] in gt_map], key=lambda x: x["task_id"])
    l2_tasks = sorted([t for t in tasks if t.get("level") == 2 and t["task_id"] in gt_map], key=lambda x: x["task_id"])
    all_selected = l1_tasks + l2_tasks
    total_tasks = len(all_selected)

    print(f"📋 Tổng số tác vụ được chọn: {total_tasks}")
    print(f"   - Level 1: {len(l1_tasks)} tasks")
    print(f"   - Level 2: {len(l2_tasks)} tasks")
    print("=======================================================================\n", flush=True)

    results = []
    l1_correct = 0
    l1_completed = 0
    l2_correct = 0
    l2_completed = 0
    completed_count = 0
    lock = threading.Lock()

    live_file = RESULTS_DIR / "l1_l2_all_live.json"
    existing_completed = {}

    if live_file.exists():
        try:
            with open(live_file, "r", encoding="utf-8") as lf:
                live_data = json.load(lf)
            for past in live_data.get("results", []):
                tid = past["task_id"]
                existing_completed[tid] = past
                results.append(past)
                completed_count += 1
                if past.get("level") == 1:
                    l1_completed += 1
                    if past.get("is_correct"):
                        l1_correct += 1
                elif past.get("level") == 2:
                    l2_completed += 1
                    if past.get("is_correct"):
                        l2_correct += 1
            if existing_completed:
                print(f"🔄 Đã khôi phục checkpoint: {len(existing_completed)}/{total_tasks} tác vụ hoàn tất!")
                print(f"   Level 1 hiện tại: {l1_correct}/{l1_completed} ({l1_correct/l1_completed*100:.1f}%)" if l1_completed else "   Level 1: 0/0")
                print(f"   Level 2 hiện tại: {l2_correct}/{l2_completed} ({l2_correct/l2_completed*100:.1f}%)" if l2_completed else "   Level 2: 0/0")
                print("-----------------------------------------------------------------------\n", flush=True)
        except Exception as e:
            print(f"⚠️ Lỗi đọc checkpoint live: {e}", flush=True)

    def process_task(item):
        nonlocal l1_correct, l1_completed, l2_correct, l2_completed, completed_count
        idx, task_dict = item
        tid = task_dict["task_id"]
        lvl = task_dict["level"]

        if tid in existing_completed:
            return existing_completed[tid]

        gt_info = gt_map.get(tid, {})
        expected_ans = str(gt_info.get("final_answer", "")).strip()

        worker_id = idx % max_workers
        print(f"🚀 [Worker #{worker_id + 1}] Bắt đầu Task L{lvl} [{tid[:8]}] (Task {idx}/{total_tasks})...", flush=True)

        run_res = run_task(task_dict, worker_id=worker_id, total_workers=max_workers)

        # Primary extraction: direct from raw output
        raw_extracted = extract_final_answer(run_res["raw_output"]) if run_res["raw_output"] else ""
        has_vn = bool(re.search(r'[à-ỹÀ-Ỹ]', raw_extracted))
        q_has_vn = bool(re.search(r'[à-ỹÀ-Ỹ]', task_dict["question"]))
        lang_mismatch = has_vn and not q_has_vn

        diagnostic_extracted = ""
        extraction_reason = ""

        if not raw_extracted or is_invalid_candidate(raw_extracted) or lang_mismatch:
            extraction_reason = "missing_raw_extracted" if not raw_extracted else ("invalid_candidate" if is_invalid_candidate(raw_extracted) else "language_mismatch")
            grounded = extract_grounded_answer(task_dict["question"], run_res["raw_output"], KEY_POOL)
            if grounded:
                diagnostic_extracted = grounded

        # Primary benchmark score: strictly evaluated on raw_extracted
        is_pass = compare_answers(raw_extracted, expected_ans) if raw_extracted else False
        diagnostic_pass = compare_answers(diagnostic_extracted, expected_ans) if diagnostic_extracted else False

        with lock:
            completed_count += 1
            if lvl == 1:
                l1_completed += 1
                if is_pass:
                    l1_correct += 1
            elif lvl == 2:
                l2_completed += 1
                if is_pass:
                    l2_correct += 1

            total_correct = l1_correct + l2_correct
            l1_pct = (l1_correct / l1_completed * 100) if l1_completed > 0 else 0.0
            l2_pct = (l2_correct / l2_completed * 100) if l2_completed > 0 else 0.0
            tot_pct = (total_correct / completed_count * 100) if completed_count > 0 else 0.0

            verdict = "✅ PASS" if is_pass else "❌ FAIL"
            print(f"\n-----------------------------------------------------------------------")
            print(f"[{completed_count}/{total_tasks}] Hoàn thành Task L{lvl} [{tid[:8]}] -> {verdict} ({run_res['execution_time']:.1f}s)")
            print(f"   Dự đoán nguyên bản: '{raw_extracted}' | Đáp án đúng: '{expected_ans}'")
            if diagnostic_extracted:
                print(f"   [Chẩn đoán Grounded]: '{diagnostic_extracted}' -> {'ĐẠT' if diagnostic_pass else 'KHÔNG ĐẠT'}")
            if run_res["error"]:
                print(f"   ⚠️ Lỗi server: {run_res['error']}")
            print(f"📊 TIẾN ĐỘ HIỆN TẠI:")
            print(f"   L1: {l1_correct}/{l1_completed} ({l1_pct:.1f}%) | L2: {l2_correct}/{l2_completed} ({l2_pct:.1f}%) | TỔNG L1+L2: {total_correct}/{completed_count} ({tot_pct:.1f}%)")
            print(f"-----------------------------------------------------------------------\n", flush=True)

            res_entry = {
                "task_id": tid,
                "level": lvl,
                "question": task_dict["question"],
                "file_name": task_dict.get("file_name"),
                "expected": expected_ans,
                "raw_extracted": raw_extracted,
                "diagnostic_extracted": diagnostic_extracted,
                "extraction_reason": extraction_reason,
                "raw_output": run_res["raw_output"],
                "is_correct": is_pass,
                "is_diagnostic_correct": diagnostic_pass,
                "execution_time": run_res["execution_time"],
                "error": run_res["error"]
            }
            results.append(res_entry)

            # Atomically save live state
            with open(live_file, "w", encoding="utf-8") as lf:
                json.dump({
                    "completed_tasks": completed_count,
                    "total_tasks": total_tasks,
                    "l1_correct": l1_correct,
                    "l1_completed": l1_completed,
                    "l1_accuracy": f"{l1_pct:.1f}%",
                    "l2_correct": l2_correct,
                    "l2_completed": l2_completed,
                    "l2_accuracy": f"{l2_pct:.1f}%",
                    "total_correct": total_correct,
                    "total_accuracy": f"{tot_pct:.1f}%",
                    "results": results
                }, lf, ensure_ascii=False, indent=2)

        return res_entry

    indexed_tasks = list(enumerate(all_selected, 1))
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
        list(executor.map(process_task, indexed_tasks))

    # Final summary report
    total_correct = l1_correct + l2_correct
    l1_pct = (l1_correct / len(l1_tasks) * 100) if l1_tasks else 0.0
    l2_pct = (l2_correct / len(l2_tasks) * 100) if l2_tasks else 0.0
    tot_pct = (total_correct / total_tasks * 100) if total_tasks else 0.0

    print("\n=======================================================================")
    print("🏁 KẾT QUẢ ĐÁNH GIÁ TOÀN DIỆN GAIA (LEVEL 1 & LEVEL 2)")
    print("=======================================================================")
    print(f"📌 Level 1: {l1_correct}/{len(l1_tasks)} ({l1_pct:.2f}%)")
    print(f"📌 Level 2: {l2_correct}/{len(l2_tasks)} ({l2_pct:.2f}%)")
    print(f"🏆 Tổng điểm L1 + L2: {total_correct}/{total_tasks} ({tot_pct:.2f}%)")
    print("=======================================================================\n", flush=True)

    out_file = RESULTS_DIR / "l1_l2_all_results.json"
    with open(out_file, "w", encoding="utf-8") as f:
        json.dump({
            "timestamp": time.time(),
            "total_tasks": total_tasks,
            "l1_total": len(l1_tasks),
            "l1_correct": l1_correct,
            "l1_accuracy": f"{l1_pct:.2f}%",
            "l2_total": len(l2_tasks),
            "l2_correct": l2_correct,
            "l2_accuracy": f"{l2_pct:.2f}%",
            "total_correct": total_correct,
            "total_accuracy": f"{tot_pct:.2f}%",
            "results": results
        }, f, ensure_ascii=False, indent=2)

    return l1_correct, l2_correct, total_correct

if __name__ == "__main__":
    workers = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    run_all_l1_l2(max_workers=workers)
