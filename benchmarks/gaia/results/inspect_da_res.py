with open(r'C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-41692.log', encoding='utf-8', errors='ignore') as f:
    text = f.read()

idx = text.find('06:32:19.224Z')
if idx != -1:
    chunk = text[idx-2000:idx+500]
    for line in chunk.split('\n'):
        print(line[:120])
