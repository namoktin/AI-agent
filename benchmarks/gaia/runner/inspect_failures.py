import json

with open(r'C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\runner\analysis_29_dump.json', 'r', encoding='utf-8') as f:
    items = json.load(f)

print(f"Total items: {len(items)}")
zero_tools = []
clamped_tools = []

for x in items:
    s = x.get('steps', 0)
    b = x.get('max_budget', 0)
    tools = x.get('tools_used', [])
    if len(tools) == 0:
        zero_tools.append(x)
    else:
        clamped_tools.append(x)
    print(f"{x['task_id']} | steps: {s}/{b} | num_tools: {len(tools)} | tools: {tools} | file: {x.get('file_name')} | ans: {x.get('extracted')} | gt: {x.get('expected')}")

print(f"\n--- SUMMARY ---")
print(f"Zero tool calls: {len(zero_tools)} / {len(items)}")
for z in zero_tools:
    print(f"  {z['task_id']} | Q: {z['question'][:70]}... | file: {z['file_name']}")
print(f"Clamped tool calls: {len(clamped_tools)} / {len(items)}")
