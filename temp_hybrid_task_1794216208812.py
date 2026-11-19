import urllib.request
import json

orcids = [
    'https://orcid.org/0000-0003-0396-0333',
    'https://orcid.org/0000-0001-6102-7846',
    'https://orcid.org/0000-0002-1053-2030',
    'https://orcid.org/0000-0002-0209-2784',
    'https://orcid.org/0000-0002-2605-6569'
]

counts = []
for orcid_url in orcids:
    orcid_id = orcid_url.split('/')[-1]
    url = f"https://pub.orcid.org/v3.0/{orcid_id}/works"
    req = urllib.request.Request(url, headers={'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0'})
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            data = json.loads(response.read().decode('utf-8'))
            groups = data.get('group', [])
            pre_2020 = 0
            for g in groups:
                has_pre_2020 = False
                for s in g.get('work-summary', []):
                    pd = s.get('publication-date')
                    if pd and pd.get('year') and pd['year'].get('value'):
                        y = int(pd['year']['value'])
                        if y < 2020:
                            has_pre_2020 = True
                if has_pre_2020:
                    pre_2020 += 1
            counts.append(pre_2020)
    except Exception as e:
        counts.append(0)

avg = sum(counts) / len(counts)
print(f"Counts: {counts}")
print(f"Average: {avg}")
