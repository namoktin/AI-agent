import re

ans = '- FINAL ANSWER: [Not found'
ans = re.sub(r'^(?:[-*#>\s]*FINAL\s*ANSWER:\s*)+', '', ans, flags=re.IGNORECASE).strip()
ans = re.sub(r'^[`\'"\{\}\[\]\*]+|[`\'"\{\}\[\]\*]+$', '', ans).strip()
print('Cleaned:', repr(ans))

val = 'YOUR ANSWER'
ans2 = re.sub(r'^(?:[-*#>\s]*FINAL\s*ANSWER:\s*)+', '', val, flags=re.IGNORECASE).strip()
ans2 = re.sub(r'^[`\'"\{\}\[\]\*]+|[`\'"\{\}\[\]\*]+$', '', ans2).strip()
print('Cleaned 2:', repr(ans2))
