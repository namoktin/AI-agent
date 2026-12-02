import json
import re
from pathlib import Path

res_file = Path(r"C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\results\level1_evaluation_final.json")
data = json.load(open(res_file, encoding="utf-8"))
failed = [r for r in data["results"] if not r["is_correct"]]

server_log_file = Path(r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-49000.log")
server_log = server_log_file.read_text(encoding="utf-8", errors="ignore") if server_log_file.exists() else ""

print("=" * 80)
print("CHI TIẾT 29 CÂU SAI VÀ NGUYÊN NHÂN:")
print("=" * 80)

for i, f in enumerate(failed, 1):
    tid = f["task_id"]
    short_id = tid[:8]
    ext = f["extracted"]
    exp = f["expected"]
    q = f["question"]
    fn = f.get("file_name")
    raw = f.get("raw_output", "")
    
    # Check trace
    idx = server_log.find(f"gaia_l1_{short_id}")
    steps = 0
    max_steps_hit = False
    cb_hit = False
    rate_limit_hit = False
    tools_used = []
    
    if idx != -1:
        next_idx = server_log.find(f"Checkpoint and backup cleared for completed task: [gaia_l1_{short_id}]")
        if next_idx == -1:
            next_idx = server_log.find(f"[gaia_l1_{short_id}]", idx + 20)
        chunk = server_log[idx:next_idx + 100] if next_idx != -1 else server_log[idx:idx+20000]
        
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
            
        for tool in ["WEB_SEARCH", "READ_URL", "RUN_CODE", "INSPECT_MEDIA", "ANALYZE_IMAGE", "READ_FILE", "FETCH_WEBPAGE"]:
            if tool in chunk:
                tools_used.append(tool)

    stop_reason = "hoàn thành"
    if max_steps_hit:
        stop_reason = "max_steps"
    elif cb_hit:
        stop_reason = "circuit_breaker"
    elif f.get("error"):
        stop_reason = "error"
        
    has_final = "FINAL ANSWER:" in raw
    fa_line = ""
    if has_final:
        fa_matches = re.findall(r"FINAL ANSWER:[^\n\r]*", raw)
        if fa_matches:
            fa_line = fa_matches[-1]

    print(f"\n[{i:02d}] Task: {short_id} | Stop: {stop_reason} | Steps: {steps} | File: {fn or 'None'}")
    print(f"     Q: {q[:90]}...")
    print(f"     Model:    {repr(ext)}")
    print(f"     Expected: {repr(exp)}")
    print(f"     FA Line:  {repr(fa_line)}")
    print(f"     Tools:    {tools_used}")
