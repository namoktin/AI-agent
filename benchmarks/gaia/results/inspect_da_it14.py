with open(r'C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-41692.log', encoding='utf-8', errors='ignore') as f:
    text = f.read()

idx = text.find('da52d699')
if idx != -1:
    chunk = text[idx:idx+30000]
    for line in chunk.split('\n'):
        if any(w in line for w in ['Shining', 'Silent', 'words', 'rate', 'tool_call', 'RUN_CODE', 'FINAL ANSWER', 'Stage 4.5']):
            print(line[:120])
