import json
import re
from pathlib import Path

res_file = Path(r"C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\level1_evaluation_final.json")
data = json.load(open(res_file, encoding="utf-8"))
failed = [r for r in data["results"] if not r["is_correct"]]

server_log_file = Path(r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-49000.log")
server_log = server_log_file.read_text(encoding="utf-8", errors="ignore") if server_log_file.exists() else ""

tasks = []
for i, f in enumerate(failed, 1):
    tid = f["task_id"]
    short_id = tid[:8]
    ext = f["extracted"]
    exp = f["expected"]
    q = f["question"]
    fn = f.get("file_name")
    raw = f.get("raw_output", "")
    
    # Locate in server log
    idx = server_log.find(f"gaia_l1_{short_id}")
    steps = 0
    max_budget = 0
    max_steps_hit = False
    cb_hit = False
    rate_limit_hit = False
    tools_used = []
    has_artifact_ref = False
    chunk = ""
    
    if idx != -1:
        next_idx = server_log.find("gaia_l1_", idx + 30)
        chunk = server_log[idx:next_idx] if next_idx != -1 else server_log[idx:idx+15000]
        
        step_matches = re.findall(r"Bước (\d+)/(\d+)", chunk)
        if step_matches:
            steps = max(int(m[0]) for m in step_matches)
            max_budget = int(step_matches[0][1])
            if steps >= max_budget:
                max_steps_hit = True
                
        if "Circuit breaker" in chunk or "circuit_breaker" in chunk:
            cb_hit = True
        if "429" in chunk:
            rate_limit_hit = True
        if "artifacts" in chunk or "output/artifacts" in chunk:
            has_artifact_ref = True
            
        for tool in ["WEB_SEARCH", "READ_URL", "RUN_CODE", "INSPECT_MEDIA", "ANALYZE_IMAGE", "READ_FILE", "FETCH_WEBPAGE"]:
            if tool in chunk and tool not in tools_used:
                tools_used.append(tool)
                
    stop_reason = "hoàn thành"
    if max_steps_hit:
        stop_reason = "max_steps"
    elif cb_hit:
        stop_reason = "circuit_breaker"
    elif f.get("error"):
        stop_reason = "error"

    tasks.append({
        "index": i,
        "task_id": short_id,
        "full_id": tid,
        "question": q,
        "file_name": fn,
        "extracted": ext,
        "expected": exp,
        "steps": steps if steps > 0 else 1,
        "max_budget": max_budget,
        "max_steps_hit": max_steps_hit,
        "stop_reason": stop_reason,
        "tools_used": tools_used,
        "has_artifact_ref": has_artifact_ref,
        "raw_tail": raw[-300:] if raw else "",
        "chunk_sample": chunk[:400]
    })

print(f"{'#':<3} | {'task_id':<8} | {'steps':<5} | {'stop_reason':<15} | {'tools':<25} | {'file':<20} | {'model':<20} | {'gt':<20}")
print("-" * 125)
for t in tasks:
    tools_str = ",".join(t["tools_used"])[:24]
    fn_str = str(t["file_name"])[:19]
    mod_str = repr(t["extracted"])[:19]
    gt_str = repr(t["expected"])[:19]
    print(f"{t['index']:<3} | {t['task_id']:<8} | {t['steps']}/{t['max_budget']:<3} | {t['stop_reason']:<15} | {tools_str:<25} | {fn_str:<20} | {mod_str:<20} | {gt_str:<20}")
