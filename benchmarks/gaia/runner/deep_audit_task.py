import json
import re
from pathlib import Path

LOG_RUN2 = Path(r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-49485.log")
LOG_RUN1 = Path(r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-49000.log")

text2 = LOG_RUN2.read_text(encoding="utf-8", errors="ignore")
text1 = LOG_RUN1.read_text(encoding="utf-8", errors="ignore")

def print_task_details(full_text, tid, run_name):
    print(f"\n{'='*35} {tid} ({run_name}) {'='*35}")
    # find all lines with tid
    matches = [m.start() for m in re.finditer(re.escape(tid), full_text)]
    if not matches:
        print(f"Task {tid} NOT FOUND in {run_name}")
        return
    
    # We want the main block
    first_idx = matches[0]
    # find start
    block_start = full_text.rfind("📌 [CheckpointManager]", 0, first_idx)
    if block_start == -1: block_start = first_idx
    # find end
    end_marker = f"Checkpoint and backup cleared for completed task: [gaia_l1_{tid}]"
    block_end = full_text.find(end_marker, first_idx)
    if block_end == -1:
        block_end = first_idx + 35000
    else:
        block_end += len(end_marker) + 500

    chunk = full_text[block_start:block_end]
    
    # Print tool calls
    tool_calls = re.findall(r"🔧 ([a-zA-Z0-9_]+) gọi \d+ công cụ \(Bước (\d+/\d+)\)\s*\{\s*\"tools\":\s*\[(.*?)\]", chunk)
    print(f"Tool calls ({len(tool_calls)}):")
    for tc in tool_calls:
        print(f"  - {tc[0]} step {tc[1]}: {tc[2].strip()}")
    
    # Print any errors or warnings
    warnings = [l.strip() for l in chunk.splitlines() if any(k in l for k in ["⚠️", "❌", "Anti-Bot", "Truncated", "TRUNCATED", "error", "Lỗi", "403", "429", "Finalize Error", "fallback"])]
    print(f"Key logs/warnings ({len(warnings)}):")
    for w in warnings[:15]:
        print(f"  {w[:120]}")

    # Print specialist responses / final answer lines
    fa = [l.strip() for l in chunk.splitlines() if "FINAL ANSWER:" in l or "Final Critique" in l or "Consensus" in l or "Strategic Directive" in l]
    print(f"Decision lines ({len(fa)}):")
    for f in fa[:10]:
        print(f"  {f[:120]}")

for tid in ['7673d772', 'b816bfce', '5188369a', '65afbc8a', 'a1e91b78', 'cca530fc', 'e142056d', '3f57289b', 'cffe0e32']:
    print_task_details(text2, tid, "Run 2")

print("\n" + "#"*80)
print("AUDIT 1f975693 (Homework.mp3) RUN 1 vs RUN 2")
print("#"*80)
print_task_details(text1, "1f975693", "Run 1")
print_task_details(text2, "1f975693", "Run 2")
