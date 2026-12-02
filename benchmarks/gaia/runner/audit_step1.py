import re
import json
from pathlib import Path

LOG_RUN2 = Path(r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-49485.log")
LOG_RUN1 = Path(r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-49000.log")

text_run2 = LOG_RUN2.read_text(encoding="utf-8", errors="ignore") if LOG_RUN2.exists() else ""
text_run1 = LOG_RUN1.read_text(encoding="utf-8", errors="ignore") if LOG_RUN1.exists() else ""

print(f"Loaded Run 2 log: {len(text_run2)} chars")
print(f"Loaded Run 1 log: {len(text_run1)} chars\n")

# Check temperature settings in code
repo_dir = Path(r"C:\Users\Nam\Desktop\AI agent")
orch_text = (repo_dir / "agents" / "AgentOrchestrator.js").read_text(encoding="utf-8", errors="ignore")
server_text = (repo_dir / "server.js").read_text(encoding="utf-8", errors="ignore")

# Find temperatures in AgentOrchestrator.js
temps = re.findall(r"temperature:\s*([0-9.]+)", orch_text)
print("--- TEMPERATURE SETTINGS IN AgentOrchestrator.js ---")
print("Found temperatures:", set(temps))

# Find consensus references
print("\n--- CONSENSUS REFERENCES ---")
for l_no, line in enumerate(orch_text.splitlines(), 1):
    if "achieveConsensus" in line or "STAGE 4: Consensus" in line:
        print(f"AgentOrchestrator.js:{l_no} -> {line.strip()[:80]}")

# Audit the specific tasks in Run 2
tasks_to_audit = [
    ('7673d772', 'SEARCH_ARTIFACT & Web Retrieval (Rule 701)'),
    ('b816bfce', 'PDF Reader (Emily Midkiff dragon article)'),
    ('5188369a', 'Web Anti-403 / Merriam-Webster Word of the Day'),
    ('65afbc8a', 'Excel Theme Color + Tint'),
    ('a1e91b78', 'Video Contact Sheet (YouTube bird count)'),
    ('cca530fc', 'Vision Coordinate Grounding (Chess Rd5)'),
    ('e142056d', 'Run Code / Minimax probability (Bob 30 coins)'),
    ('3f57289b', 'Consensus / Baseball Walks AB 519'),
    ('1f975693', 'Audio Ingestion / Homework.mp3'),
    ('cffe0e32', 'Secret Santa / Final Synthesis Overthinking')
]

print("\n" + "="*80)
print("BƯỚC 1: KIỂM TOÁN CHI TIẾT TRACE RUN 2 CHO TỪNG TÁC VỤ")
print("="*80)

def extract_task_log(full_text, tid):
    # Find start and end of task
    pos = full_text.find(f"gaia_l1_{tid}")
    if pos == -1:
        pos = full_text.find(tid)
    if pos == -1:
        return ""
    # Look for start of task directive or plan
    start_pos = full_text.rfind(f"gaia_l1_{tid}", 0, pos + 50)
    if start_pos == -1:
        start_pos = pos
    end_marker = f"Checkpoint and backup cleared for completed task: [gaia_l1_{tid}]"
    end_pos = full_text.find(end_marker, start_pos)
    if end_pos != -1:
        return full_text[start_pos:end_pos + len(end_marker)]
    return full_text[start_pos:start_pos + 40000]

for tid, desc in tasks_to_audit:
    chunk2 = extract_task_log(text_run2, tid)
    print(f"\n>>> [{tid}] {desc} (Run 2 log length: {len(chunk2)})")
    if not chunk2:
        print("   ❌ Không tìm thấy task id trong log Run 2!")
        continue

    # Tools called
    tool_matches = re.findall(r"gọi \d+ công cụ \(Bước \d+/\d+\)\s*\{\s*\"tools\":\s*\[(.*?)\]", chunk2)
    tools = []
    for tm in tool_matches:
        for t in tm.split(","):
            t_clean = t.replace('"', '').strip()
            if t_clean:
                tools.append(t_clean)
    print(f"   🔧 Tools được gọi ({len(tools)} lượt): {tools}")

    # Specific Phase 3 tool checks
    called_search_art = "SEARCH_ARTIFACT" in chunk2
    called_pdf = "PDF Extraction Engine" in chunk2 or "pdf_extractor" in chunk2 or ".pdf" in chunk2
    called_excel_helper = "excel_color_helper" in chunk2
    called_contact_sheet = "contact_sheet" in chunk2 or "Contact Sheet" in chunk2
    called_coord_grounding = "CRITICAL COORDINATE" in chunk2

    print(f"   🔍 Phase 3 feature triggered:")
    print(f"      - SEARCH_ARTIFACT: {'CÓ' if called_search_art else 'KHÔNG'}")
    print(f"      - PDF Engine: {'CÓ' if called_pdf else 'KHÔNG'}")
    print(f"      - Excel Color Helper: {'CÓ' if called_excel_helper else 'KHÔNG'}")
    print(f"      - Contact Sheet: {'CÓ' if called_contact_sheet else 'KHÔNG'}")
    print(f"      - Coord Grounding: {'CÓ' if called_coord_grounding else 'KHÔNG'}")

    # Find final answer output in chunk
    fa_matches = re.findall(r"FINAL ANSWER:\s*([^\n\r]+)", chunk2)
    if fa_matches:
        print(f"   🏁 Final Answer trong trace: {fa_matches[-1]}")
    else:
        print("   ⚠️ Không tìm thấy FINAL ANSWER trong chunk log!")

# Specially diff 1f975693 (Homework.mp3) between Run 1 and Run 2
print("\n" + "="*80)
print("DIFF TRACE 1f975693 (Homework.mp3): Run 1 vs Run 2")
print("="*80)
chunk1_hw = extract_task_log(text_run1, "1f975693")
chunk2_hw = extract_task_log(text_run2, "1f975693")

print(f"Run 1 log size: {len(chunk1_hw)} | Run 2 log size: {len(chunk2_hw)}")
# Check audio pipeline mentions
print("Run 1 audio lines:")
for line in chunk1_hw.splitlines():
    if any(k in line for k in ["MultimodalIngestion", "audio", "transcribe", "Homework", "Whisper", "ffmpeg"]):
        print("  R1:", line.strip()[:100])

print("Run 2 audio lines:")
for line in chunk2_hw.splitlines():
    if any(k in line for k in ["MultimodalIngestion", "audio", "transcribe", "Homework", "Whisper", "ffmpeg"]):
        print("  R2:", line.strip()[:100])
