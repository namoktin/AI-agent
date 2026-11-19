with open(r'C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-41577.log', encoding='utf-8', errors='ignore') as f:
    text = f.read()

print("Length of task-41577.log:", len(text))
for tid in ['bec74516', '8d46b8d6', '983bba7c', 'de9887f5']:
    pos = text.find(tid)
    print(f"Task {tid} found at index: {pos}")
    if pos != -1:
        # find FINAL ANSWER
        fa_pos = text.find('FINAL ANSWER', pos)
        if fa_pos != -1 and fa_pos - pos < 50000:
            print(f"  FINAL ANSWER near {tid}: {text[fa_pos:fa_pos+100]}")
