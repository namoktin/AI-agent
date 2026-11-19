log_file = r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-45095.log"

with open(log_file, "r", encoding="utf-8", errors="ignore") as f:
    lines = f.readlines()

for i in range(7425, min(len(lines), 7550)):
    print(f"[{i}] {lines[i].strip()[:140]}")
