import re

log_path = r"C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-45022.log"

print("Searching log for de9887f5...")
with open(log_path, "r", encoding="utf-8", errors="ignore") as f:
    lines = f.readlines()

for i, l in enumerate(lines):
    if "de9887f5" in l:
        print(f"Line {i}: {l.strip()}")
        # print 5 lines after
        for j in range(i+1, min(i+15, len(lines))):
            print(f"   + {lines[j].strip()}")
        print("-" * 40)
