with open(r'C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-41439.log', encoding='utf-8', errors='ignore') as f:
    lines = f.readlines()

for i in range(3645, min(len(lines), 3735)):
    print(f"L{i}: {lines[i].rstrip()[:120]}")
