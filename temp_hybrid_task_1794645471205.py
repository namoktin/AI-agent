import urllib.request
import json

orcids = ['0000-0003-0396-0333', '0000-0002-2605-6569', '0000-0001-6102-7846', '0000-0002-0209-2784', '0000-0002-1053-2030']
results = []
for orcid in orcids:
    url = f'https://pub.orcid.org/v3.0/{orcid}/works'
    req = urllib.request.Request(url, headers={'Accept': 'application/json'})
    with urllib.request.urlopen(req) as response:
        data = json.loads(response.read().decode())
        count = sum(1 for work in data.get('group', []) for summary in work.get('work-summary', []) if summary.get('publication-date') and int(summary['publication-date'].get('year', {}).get('value', 2021)) < 2020)
        results.append(count)
print(sum(results) / len(results))
