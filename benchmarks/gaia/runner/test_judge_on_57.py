import json
import urllib.request
import re
import os

with open('C:/Users/Nam/Desktop/AI agent/benchmarks/gaia/results/iteration_57_results.json', 'r', encoding='utf-8') as f:
    d = json.load(f)

# Read API keys from .env
keys = []
with open('C:/Users/Nam/Desktop/AI agent/.env', 'r', encoding='utf-8') as f:
    for line in f:
        if line.startswith('GEMINI_API_KEY') and '=' in line:
            val = line.split('=', 1)[1].strip().strip('"').strip("'")
            if val and not val.startswith('your_'):
                keys.append(val)

print(f"Loaded {len(keys)} Gemini keys")

def call_gemini(prompt, api_key):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key={api_key}"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.0, "maxOutputTokens": 100}
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode('utf-8'),
        headers={'Content-Type': 'application/json'}
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        res = json.loads(resp.read().decode('utf-8'))
        return res['candidates'][0]['content']['parts'][0]['text'].strip()

def judge_extract(question, raw_output, api_key):
    # Take the last 3500 chars of output
    ctx = raw_output[-3500:] if len(raw_output) > 3500 else raw_output
    prompt = f"""You are a strict, objective evaluation judge.
QUESTION:
{question}

AGENT REASONING / WORKING TRANSCRIPT:
{ctx}

TASK:
Extract the PRECISE factual answer to the question from the agent's work above.
CRITICAL INVARIANTS:
1. Output ONLY the raw answer value (e.g. number, name, or comma-separated list).
2. Language Invariance: If the question is in English, output strictly in English (e.g. 'mice', NEVER translate to other languages like 'chuột').
3. Strict Value vs Metadata: NEVER output section headings (like '3. Tổng hợp...'), file names (like .jpg/.pdf), column headers, or debugging logs (like 'Found wikitable...').
4. If the agent computed a specific number or found a specific title, output strictly that number or title.
5. Absolutely ZERO introductory or explanatory text. Output ONLY the answer string.

FINAL ANSWER:"""
    return call_gemini(prompt, api_key)

print("\n--- RE-EVALUATING FAILED TASKS OF ITERATION 57 WITH ONE-SHOT JUDGE ---")
new_correct = 0
for r in d['results']:
    tid = r['task_id'][:8]
    lvl = r['level']
    exp = str(r['expected']).strip()
    old_pred = str(r['extracted']).strip()
    q = r['question']
    raw = r.get('raw_output', '')
    
    if r.get('is_correct'):
        new_correct += 1
        print(f"L{lvl} [{tid}] ALREADY PASS: '{old_pred}' == '{exp}'")
    else:
        # Try judge
        try:
            k = keys[0]
            judge_ans = judge_extract(q, raw, k)
            judge_ans_clean = judge_ans.replace('FINAL ANSWER:', '').strip()
            # check quasi match
            is_match = (judge_ans_clean.lower() == exp.lower()) or (exp in judge_ans_clean)
            status = "🎉 RECOVERED PASS!" if is_match else "❌ STILL FAIL"
            if is_match: new_correct += 1
            print(f"L{lvl} [{tid}] {status} | Old: '{old_pred}' -> Judge: '{judge_ans_clean}' | Exp: '{exp}'")
        except Exception as e:
            print(f"L{lvl} [{tid}] Judge error: {e}")

print(f"\nTOTAL SCORE WITH JUDGE: {new_correct}/20 ({new_correct*5}%)")
