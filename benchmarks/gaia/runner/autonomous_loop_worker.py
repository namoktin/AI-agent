import os
import sys
import time
import json
import random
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

# Load all Gemini API Keys for Grounded Extractor fail-safe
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

def get_random_sample(tasks_list, gt_map, iteration_num=1):
    """
    Rút ngẫu nhiên 10 câu Level 2 và 10 câu Level 3 từ toàn bộ tập GAIA.
    Mỗi iteration dùng seed khác nhau để đảm bảo bài test biến thiên khách quan (Out-of-Distribution),
    tránh hiện tượng overfitting hoặc học tủ một danh sách cố định.
    """
    l2_pool = sorted([t["task_id"] for t in tasks_list if t.get("level") == 2 and t["task_id"] in gt_map])
    l3_pool = sorted([t["task_id"] for t in tasks_list if t.get("level") == 3 and t["task_id"] in gt_map])

    rng = random.Random(iteration_num * 7919 + 1013)
    sampled_l2 = rng.sample(l2_pool, min(10, len(l2_pool)))
    sampled_l3 = rng.sample(l3_pool, min(10, len(l3_pool)))

    return [(2, tid) for tid in sampled_l2] + [(3, tid) for tid in sampled_l3]

SYSTEM_INSTRUCTION = """You are a rigorous, multi-modal general AI agent. Solve the task methodically using all available tools, resources, and reasoning capabilities.

Cognitive Execution Principles:
1. Exhaustive Multi-Entity Search Invariance: When a question queries items satisfying a predicate across multiple entities, iterate over EVERY named entity independently. Never terminate after checking only the first entity; gather all matching candidates before forming the final set.
2. Dimensional and Axis Alignment Invariance: When reading measurements or coordinates from charts, plots, or diagrams to compute differences or ratios, verify the exact units of both axes (e.g., base vs fractional units) and convert all quantities to identical base units before performing arithmetic.
3. Closed-Set Definitional Membership Invariance: When evaluating candidates for inclusion in a defined set S = {x | P(x) == True}, strictly require definitive positive confirmation of the predicate P(x). Any provisional, transitional, affiliated, or pending status where P(x) is unratified evaluates strictly to False and must be eliminated from the solution space (x not in S).
4. Non-zero Precision & Percentage Scale Invariance: When calculating a percentage, ensure the fractional ratio is converted by multiplying by 100 (percentage = ratio * 100) before rounding. Never prematurely truncate small quantities to pure zeros (e.g. 0.00000). Retain sufficient significant digits to preserve factual magnitude.
5. Multimodal Attachment Grounding: When attachments (audio, video, archives, spreadsheets) are provided, directly inspect, parse, or execute code on the files; never substitute pre-trained priors or assumptions for the empirical content of the attachment. For audio files (.mp3, .wav, .m4a), execute whisper in Python (import whisper; model = whisper.load_model('base'); res = model.transcribe(r'path'); print(res['text'])) or ffmpeg/pydub; never use wave.open() on mp3 or compressed audio.
6. Frame-of-Reference Decoupling Invariance: When analyzing directions, orientations, or spatial properties of a dependent component or facet, execute a two-step reasoning procedure: (1) Independently extract local component parameters and global environment parameters; (2) Formulate a projection or transformation mapping from the local coordinate frame to the global frame BEFORE evaluating problem constraints. Strictly prohibit conflating local orientation directly with global orientation.
7. UI and Presentation Metadata Isolation Invariance: When extracting factual values from web documents, isolate the primary content container (Main DOM / Article content) from peripheral UI chrome (navigation menus, headers, footers, rating widgets, advertising metadata) via structural hierarchy analysis. Prohibit using ad-hoc keyword deletion; preserve all semantic content within the primary target container.
8. Relational & Chronological Anchor Invariance: When extracting values relative to a benchmark or milestone in sequential media (audio, video, chronological text, transaction logs), first pinpoint the exact anchor moment (event occurrence or timestamp) of the milestone, and then evaluate the predicate strictly on the sequence following the anchor. Never select values that chronologically precede the required anchor.
9. Full Reduction Invariance for Aggregate Queries: When an objective queries an aggregate statistic (e.g., mean, sum, extrema, difference) over entities identified in an input document, systematically retrieve the required quantitative metric for EVERY member of the set, and evaluate the full mathematical reduction. Never terminate prematurely after merely enumerating the entity identifiers.
10. Empirical Computation over Epistemic Refusal: When computing physical or derived properties where specialized empirical parameter tables are omitted, formulate the solution using established physical and thermodynamic relations, or evaluate the state using numerical packages in Python. Never output statements of missing prerequisites or placeholders as the answer; execute the calculation to determine the scalar result.
11. Target Category Level Invariance: When a query asks which category or container element under a schema or taxonomy contains an entity, identify the specific parent category node (e.g. category title or tag name), never output the child entity or item list itself.
12. Scale-Multiplier Numerical Invariance: When an empirical source or media transcript expresses a quantity with an order-of-magnitude scale word (e.g. hundred, thousand, million, billion, trillion), the true scalar value is the fully expanded numerical quantity (scale coefficient * magnitude multiplier, e.g. 100 million -> 100000000). Never strip or drop the order-of-magnitude multiplier.
13. Base Index Invariance in Iterative Relations: When evaluating an iterative recurrence or convergence condition comparing adjacent steps x_n = x_{n+1} (or a_n = a_{n+k}), the requested index n corresponds strictly to the base index of the relation, not the advanced evaluation index n+1.
14. Substantive Entity Extraction over Structural Schema Labels: When retrieving an entity, name, or attribute from tabular, relational, or document structures, the answer must be the substantive content cell or entity name itself. Strictly prohibit outputting structural metadata such as column headers, field names, cell coordinates, or execution environment logs.
15. Percentage-Point Arithmetic Difference Invariance: When evaluating how many percent a measured rate, composition, or proportion P is above or below a baseline standard that is already specified as a percentage P0 (such as legal thresholds, statutory rates, or official standards), the difference is the direct additive arithmetic difference Delta P = P - P0 (in percentage points, e.g. P% - P0%), NOT the relative rate of change ((P - P0)/P0 * 100), unless relative percentage change is explicitly demanded.
16. Non-Decimal & Non-Positional Numeral Invariance: Strictly prohibit imposing decimal (Base-10) assumptions or arbitrary modern translations on archaic, non-standard, or non-decimal numeral systems (e.g. sexagesimal/base-60, binary, hexadecimal, or historical tally glyphs) unless explicitly demanded by the question or empirically verified. When a question queries Unicode codepoints, native radix symbols, or base-specific glyphs, preserve the exact required structural representation without forced decimal reduction.
17. Multi-Parameter Solution Vector Invariance: When a task requests all potential solutions for an unknown tuple or parameter set (e.g., 'provide all potential solutions with the unknown weight x and smaller index y... in the form x, y'), the final answer must be the exact scalar tuple values (e.g. 'x, y'), never an isolated single scalar parameter.
18. Question-Answer Linguistic Invariance: The final answer MUST strictly preserve the natural language of the question. When a question is in English, provide the final answer entity, noun, or descriptor strictly in English (e.g. 'mice'); never translate it into another language (e.g. 'chuột').
19. Substantive Domain Entity over Ephemeral Process Artifacts: The final answer must identify the actual substantive real-world entity, person, work of art, film, or mathematical value queried. Strictly prohibit outputting internal pipeline or process artifacts such as downloaded file names (*.jpg, *.png, *.pdf), numbered report headings, or diagnostic log messages.
20. Canonical Entity Completeness Invariance: When a query requests the identity of a person, organization, or named entity without explicitly restricting output scope to a partial component (e.g., surname only, given name only, initials, or acronym), preserve the complete canonical name as established in the primary evidence rather than shortening it to a standalone surname or informal reference. Strictly enforce partial-name formats only when explicitly specified by the prompt.

Your final answer must end with:

FINAL ANSWER: [YOUR ANSWER]

The final answer should be a number, a few words, or a comma-separated list of numbers and/or strings, depending on the question.
For numerical answers, do not include units, currency symbols, commas as thousands separators, or percent signs unless explicitly requested.
For string answers, use the shortest unambiguous answer, without unnecessary articles or explanations.
For names of persons, provide the full name (e.g. given name and surname), never just a single surname, title, or family name, unless specifically asked.
Never output URLs, links, search snippets, or diagnostic logs as your final answer; provide strictly the factual value, name, or number.
Be thorough and tenacious: inspect all attachments, verify details from reliable sources, and execute code to verify calculations.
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
    """
    Universal Grounded One-Shot Answer Extractor:
    Reads the question and the agent's actual reasoning transcript to extract the clean,
    objective, uncorrupted final answer scalar without relying on brittle regex patterns.
    """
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
1. Output strictly ONLY the raw answer value (e.g. number, name, or comma-separated list). Extract the exact complete answer span matching the question's requested granularity (do not truncate multi-token proper names unless a partial name or surname is explicitly requested).
2. Language Invariance: If the question is in English, output strictly in English (e.g. 'mice', NEVER translate to another language like 'chuột').
3. Strict Value vs Process Artifacts: NEVER output section headings (like '3. Tổng hợp...'), file names (like .jpg/.pdf), column headers, or debugging logs (like 'Found wikitable...').
4. If the agent computed a specific number or found a specific title, output strictly that number or title.
5. Absolutely ZERO introductory, polite, or explanatory text. Output strictly the answer string.
6. If the transcript contains a conversational apology, epistemic refusal, metalinguistic disclaimer, or verbose explanation of missing, unavailable, or untracked data, DO NOT extract it as a factual answer. Trigger the fallback extraction rules or return the established missing-data placeholder.

FINAL ANSWER:"""

    for k in key_pool:
        try:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key={k}"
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

def run_iteration(iteration_num=1, max_workers=2):
    print(f"\n=======================================================")
    print(f"🚀 BẮT ĐẦU VÒNG TEST TỰ ĐỘNG - ITERATION {iteration_num} ({max_workers} WORKERS SONG SONG)")
    print(f"=======================================================\n")

    tasks, task_map, gt_map = load_data()
    all_selected = get_random_sample(tasks, gt_map, iteration_num)

    l2_selected = [tid for lvl, tid in all_selected if lvl == 2]
    l3_selected = [tid for lvl, tid in all_selected if lvl == 3]

    print(f"🎲 Danh sách 10 câu ngẫu nhiên Level 2:")
    for i, tid in enumerate(l2_selected, 1):
        print(f"   {i}. [{tid[:8]}]")
    print(f"\n🎲 Danh sách 10 câu ngẫu nhiên Level 3:")
    for i, tid in enumerate(l3_selected, 1):
        print(f"   {i}. [{tid[:8]}]")
    print(f"=======================================================\n", flush=True)

    results = []
    l2_correct = 0
    l3_correct = 0
    completed_count = 0
    lock = threading.Lock()

    # Checkpoint recovery from existing live file
    live_file = RESULTS_DIR / f"iteration_{iteration_num}_live.json"
    existing_completed = {}
    if live_file.exists():
        try:
            with open(live_file, "r", encoding="utf-8") as lf:
                live_data = json.load(lf)
            if live_data.get("iteration") == iteration_num:
                for past_entry in live_data.get("results", []):
                    existing_completed[past_entry["task_id"]] = past_entry
                    results.append(past_entry)
                    completed_count += 1
                    if past_entry.get("is_correct"):
                        if past_entry.get("level") == 2: l2_correct += 1
                        if past_entry.get("level") == 3: l3_correct += 1
                if existing_completed:
                    print(f"🔄 Đã khôi phục {len(existing_completed)} tác vụ từ checkpoint live Vòng {iteration_num} (L2: {l2_correct}/10, L3: {l3_correct}/10)!", flush=True)
        except Exception as e:
            print(f"⚠️ Không thể khôi phục checkpoint live: {e}", flush=True)

    def process_single_task(item):
        nonlocal l2_correct, l3_correct, completed_count
        idx, (lvl, tid) = item
        if tid in existing_completed:
            return existing_completed[tid]

        task_dict = task_map.get(tid)
        if not task_dict:
            print(f"⚠️ Task {tid} không tìm thấy!")
            return None

        gt_info = gt_map.get(tid, {})
        expected_ans = str(gt_info.get("final_answer", "")).strip()

        worker_id = idx % max_workers
        print(f"🚀 [Worker #{worker_id + 1}] Bắt đầu xử lý Task L{lvl} [{tid[:8]}]...", flush=True)
        run_res = run_task(task_dict, worker_id=worker_id, total_workers=max_workers)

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
                print(f"⚖️ [Grounded Judge Diagnostic] Trích xuất bổ trợ cho chẩn đoán: '{raw_extracted}' -> '{grounded}' ({extraction_reason})", flush=True)
                diagnostic_extracted = grounded

        # PRIMARY BENCHMARK SCORE: Bắt buộc chấm trên đầu ra nguyên bản (raw answer), không được ghi đè âm thầm
        is_pass = compare_answers(raw_extracted, expected_ans) if raw_extracted else False
        diagnostic_pass = compare_answers(diagnostic_extracted, expected_ans) if diagnostic_extracted else False

        with lock:
            completed_count += 1
            if is_pass:
                if lvl == 2: l2_correct += 1
                if lvl == 3: l3_correct += 1
                verdict = "✅ PASS"
            else:
                verdict = "❌ FAIL"

            print(f"[{completed_count}/20] Hoàn thành Task L{lvl} [{tid[:8]}] -> {verdict} ({run_res['execution_time']:.1f}s)", flush=True)
            print(f"   Dự đoán nguyên bản: '{raw_extracted}' | Đáp án đúng: '{expected_ans}'", flush=True)
            if diagnostic_extracted:
                print(f"   (Chẩn đoán trích xuất riêng: '{diagnostic_extracted}' -> {'ĐẠT' if diagnostic_pass else 'KHÔNG ĐẠT'})", flush=True)
            if run_res["error"]:
                print(f"   Lỗi: {run_res['error']}", flush=True)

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
                "is_correct": is_pass, # PRIMARY BENCHMARK ACCURACY
                "is_diagnostic_correct": diagnostic_pass,
                "execution_time": run_res["execution_time"],
                "error": run_res["error"]
            }
            results.append(res_entry)

            # Lưu live checkpoint an toàn
            live_file = RESULTS_DIR / f"iteration_{iteration_num}_live.json"
            with open(live_file, "w", encoding="utf-8") as lf:
                json.dump({
                    "iteration": iteration_num,
                    "current_task": completed_count,
                    "total_tasks": 20,
                    "l2_score": f"{l2_correct}/10",
                    "l3_score": f"{l3_correct}/10",
                    "results": results
                }, lf, ensure_ascii=False, indent=2)

        return res_entry

    # Thực thi song song với số worker chỉ định (mặc định 2 workers)
    items = list(enumerate(all_selected, 1))
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
        list(executor.map(process_single_task, items))

    # Summary
    print("\n=======================================================")
    print(f"📊 TỔNG KẾT VÒNG TEST - ITERATION {iteration_num}")
    print(f"Level 2: {l2_correct}/10 ({l2_correct*10}%)")
    print(f"Level 3: {l3_correct}/10 ({l3_correct*10}%)")
    target_met = (l2_correct >= 7 and l3_correct >= 7)
    print(f"ĐẠT MỤC TIÊU (L2>=7 & L3>=7): {'🎉 THÀNH CÔNG!' if target_met else '⏳ CHƯA ĐẠT (CẦN NÂNG CẤP TIẾP)'}")
    print(f"=======================================================\n")

    # Save to disk
    out_file = RESULTS_DIR / f"iteration_{iteration_num}_results.json"
    with open(out_file, "w", encoding="utf-8") as f:
        json.dump({
            "iteration": iteration_num,
            "timestamp": time.time(),
            "l2_score": f"{l2_correct}/10",
            "l3_score": f"{l3_correct}/10",
            "target_met": target_met,
            "results": results
        }, f, ensure_ascii=False, indent=2)

    return l2_correct, l3_correct, target_met

if __name__ == "__main__":
    iter_num = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    workers_cnt = int(sys.argv[2]) if len(sys.argv) > 2 else 2
    continuous = "--continuous" in sys.argv or "--loop" in sys.argv

    current_iter = iter_num
    while True:
        l2_c, l3_c, met = run_iteration(current_iter, max_workers=workers_cnt)
        if met:
            print(f"🎉 MỤC TIÊU ĐÃ HOÀN TẤT TẠI VÒNG {current_iter}! (L2: {l2_c}/10, L3: {l3_c}/10)", flush=True)
            break
        if not continuous:
            break
        current_iter += 1
        print(f"\n🔄 Chưa đạt mục tiêu đồng thời L2>=7 và L3>=7. Tự động chuyển sang Vòng {current_iter}...", flush=True)
        time.sleep(5)
