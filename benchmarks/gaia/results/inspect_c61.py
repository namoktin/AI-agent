import json

with open('benchmarks/gaia/results/iteration_47_live.json', 'r', encoding='utf-8') as f:
    data = json.load(f)

for v in data.get("results", []):
    if "c61d22de" in v.get("task_id", ""):
        print("Task c61d22de:")
        print("Raw output:", repr(v.get("raw_output")))
        print("Error:", v.get("error"))
        print("Execution time:", v.get("execution_time"))
