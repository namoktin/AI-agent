import urllib.request
import json

orcids = [
    "0000-0003-0396-0333",
    "0000-0002-2605-6569",
    "0000-0001-6102-7846",
    "0000-0002-0209-2784",
    "0000-0002-1053-2030"
]

counts = []
for orcid in orcids:
    url = f"https://pub.orcid.org/v3.0/{orcid}/works"
    req = urllib.request.Request(url
, headers={'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0'})
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            data = json.loads(response.read().decode())
            groups = data.get('group', [])
            pre_2020 = 0
            for g in groups:
                summaries = g.get('work-summary', [])
                is_pre_2020 = False
                for s in summaries:
                    year_obj = s.get('publication-date')
                    if year_obj and year_obj.get('year') and year_obj['year'].get('value'):
                        y = int(year_obj['year']['value'])
                        if y < 2020:
                            is_pre_2020 = True
                            break
                if is_pre_2020:
                    pre_2020 += 1
            counts.append(pre_2020)
    except Exception as e:
        counts.append(0)

avg = sum(counts) / len(counts)
print("Average:", avg)