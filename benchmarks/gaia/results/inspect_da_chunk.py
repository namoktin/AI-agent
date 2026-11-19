with open(r'C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-41439.log', encoding='utf-8', errors='ignore') as f:
    text = f.read()

import re
idx = text.find('da52d699')
if idx != -1:
    chunk = text[idx:idx+8000]
    print("--- CHUNK AROUND da52d699 ---")
    for line in chunk.split('\n')[:80]:
        print(line[:120])
