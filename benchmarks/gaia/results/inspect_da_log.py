with open(r'C:\Users\Nam\.gemini\antigravity\brain\5b497de6-9581-4591-a211-6df39eec5973\.system_generated\tasks\task-41439.log', encoding='utf-8', errors='ignore') as f:
    lines = f.readlines()

da_lines = []
for i, line in enumerate(lines):
    if 'da52d699' in line:
        da_lines.append(i)

print("Matches for da52d699 at line indices:", da_lines)
if da_lines:
    start = max(0, da_lines[0] - 5)
    end = min(len(lines), da_lines[-1] + 150)
    print(f"Showing lines {start} to {end}:")
    for j in range(start, end):
        if any(keyword in lines[j] for keyword in ['FINAL ANSWER', 'Finalize', 'Remediation', 'Synthesize', 'Result', 'Error', 'STAGE 4', 'STAGE 5', 'Col 9']):
            print(f"L{j}: {lines[j].strip()[:150]}")
