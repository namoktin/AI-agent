import os, urllib.request, json
from dotenv import load_dotenv

load_dotenv('C:/Users/Nam/Desktop/AI agent/.env')
raw = os.getenv('GEMINI_API_KEYS') or os.getenv('GEMINI_API_KEY')
keys = [k.strip() for k in raw.split(',') if k.strip()]

model = "gemini-3.1-flash-lite"
print(f"Testing {len(keys)} keys on model: {model}")
for i, k in enumerate(keys):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={k}"
    payload = json.dumps({"contents": [{"parts": [{"text": "ping"}]}]}).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            print(f"Key #{i+1}: OK (status={resp.status})")
    except urllib.error.HTTPError as e:
        print(f"Key #{i+1}: HTTP {e.code} - {e.reason}")
    except Exception as e:
        print(f"Key #{i+1}: Error: {e}")
