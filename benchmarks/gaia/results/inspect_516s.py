log_file = r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-45254.log"

with open(log_file, "r", encoding="utf-8", errors="ignore") as f:
    lines = f.readlines()

for i in range(7230, min(len(lines), 7350)):
    print(f"[{i}] {lines[i].strip()[:140]}")
