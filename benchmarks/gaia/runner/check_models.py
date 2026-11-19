import os
import json
import urllib.request

key = ""
with open('.env', 'r', encoding='utf-8') as f:
    for line in f:
        if line.startswith('GEMINI_API_KEY='):
            key = line.strip().split('=', 1)[1]
            break

print("Using key suffix:", key[-6:] if key else "None")
url = f"https://generativelanguage.googleapis.com/v1beta/models?key={key}"
try:
    with urllib.request.urlopen(url, timeout=10) as resp:
        d = json.loads(resp.read().decode('utf-8'))
        models = [m['name'].replace('models/', '') for m in d.get('models', []) if 'generateContent' in m.get('supportedGenerationMethods', [])]
        print("All models count:", len(models))
        print("Models:")
        for m in sorted(models):
            print(" -", m)
except Exception as e:
    print("Error:", e)
