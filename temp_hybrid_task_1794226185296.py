import urllib.request
import json

orcids = [
    ("Manuela Nagel", "https://orcid.org/0000-0003-0396-0333"),
    ("Tatjana Gavrilenko", "https://orcid.org/0000-0002-2605-6569"),
    ("John Bamberg", "https://orcid.org/0000-0001-6102-7846"),
    ("David Ellis", "https://orcid.org/0000-0002-0209-2784"),
    ("Peter Giovannini", "https://orcid.org/0000-0002-1053-2030")
]

counts = []
for name, orcid in orcids:
    orcid_id = orcid.split('/')[-1]
    url = f"https://pub.orcid.org/v3.0/{orcid_id}/works"
    req = urllib.request.Request(url, headers={'Accept': 'application/json'})
    with urllib.request.urlopen(req) as resp:
        data = json.loads(resp.read().decode('utf-8'))
        groups = data.get('group', [])
        pre_2020_count = 0
        for g in groups:
            summaries = g.get('work-summary', [])
            is_pre_2020 = False
            for s in summaries:
                year_obj = s.get('publication-date', {})
                year_val = year_obj.get('year', {}) if year_obj else None
                if year_val and year_val.get('value'):
                    try:
                        if int(year_val['value']) < 2020:
                            is_pre_2020 = True
                            break
                    except:
                        pass
            if is_pre_2020:
                pre_2020_count += 1
        counts.append(pre_2020_count)

avg = sum(counts) / len(counts)
print("Counts:", counts)
print("Average:", avg)