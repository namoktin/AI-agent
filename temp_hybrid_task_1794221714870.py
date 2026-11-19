import json
import urllib.request
import re

file_path = r"C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\data\attachments\bec74516-02fc-48dc-b202-55e78d0e17cf.jsonld"
with open(file_path, 'r', encoding='utf-8') as f:
    text = f.read()

orcids = set(re.findall(r'0000-[0-9]{4}-[0-9]{4}-[0-9]{3}[0-9X]', text))
counts = []

for orcid_id in sorted(orcids):
    url = f"https://pub.orcid.org/v3.0/{orcid_id}/works"
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            d = json.loads(response.read().decode('utf-8'))
            groups = d.get('group', [])
            pre_2020_count = 0
            for g in groups:
                for s in g.get('work-summary', []):
                    pub_date = s.get('publication-date')
                    if pub_date and pub_date.get('year') and pub_date.get('year').get('value'):
                        if int(pub_date.get('year').get('value')) < 2020:
                            pre_2020_count += 1
                            break
            counts.append(pre_2020_count)
    except Exception as e:
        pass

avg = sum(counts) / len(counts) if counts else 0
print(f"Average: {avg}")
