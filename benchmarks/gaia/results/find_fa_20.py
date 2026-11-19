with open(r'C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-41439.log', encoding='utf-8', errors='ignore') as f:
    text = f.read()

pos = text.find('FINAL ANSWER: 20')
if pos != -1:
    print("Found 'FINAL ANSWER: 20' at position", pos)
    chunk = text[pos-3000:pos+200]
    for line in chunk.split('\n')[-30:]:
        print(line[:120])
else:
    print("Not found")
