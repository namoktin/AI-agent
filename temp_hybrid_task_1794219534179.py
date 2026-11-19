import urllib.request
import json

orcids = [
    'https://orcid.org/0000-0003-0396-0333',
    'https://orcid.org/0000-0002-2605-6569',
    'https://orcid.org/0000-0001-6102-7846',
    'https://orcid.org/0000-0002-0209-2784',
    'https://orcid.org/0000-0002-1053-2030'
]

counts = {}
for orcid in orcids:
    orcid_id = orcid.split('/')[-1]
    url = f"https://pub.orcid.org/v3.0/{orcid_id}/works"
    req = urllib.request.Request(url, headers={'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0'})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode('utf-8'))
            pre_2020 = 0
            for g in data.get('group', []):
                years = []
                for s in g.get('work-summary', []):
                    pd = s.get('publication-date')
                    if pd and pd.get('year') and pd['year'].get('value'):
                        years.append(int(pd['year']['value']))
                if years and min(years) < 2020:
                    pre_2020 += 1
            counts[orcid_id] = pre_2020
    except Exception as e:
        counts[orcid_id] = 0

total_works = sum(counts.values())
average_works = total_works / len(orcids)
print(f"Total: {total_works}, Average: {average_works}")
