import json

with open('memory/checkpoints/cp_gaia_c61d22de-5f6c-4958-a7f6-5e9707bd3466.json', 'r', encoding='utf-8') as f:
    cp = json.load(f)

specs = cp.get("stageData", {}).get("specialists", [])
for i, s in enumerate(specs):
    print(f"--- Spec {i} ---")
    print("Agent:", s.get("agent"))
    print("Success:", s.get("success"))
    print("Error:", s.get("error"))
    print("Thoughts:", repr(s.get("thoughts", ""))[:200])
