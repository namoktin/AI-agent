import json
import urllib.request

file_path = r"C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\data\attachments\bec74516-02fc-48dc-b202-55e78d0e17cf.jsonld"
with open(file_path, "r", encoding="utf-8") as f:
    data = json.load(f)

def extract_people(obj):
    people = []
    if isinstance(obj, dict):
        if obj.get("@type") == "Person" or "orcid.org" in str(obj.get("@id", "")) or any("orcid.org" in str(v) for v in obj.values() if isinstance(v, str)):
            people.append(obj)
        for k, v in obj.items():
            people.extend(extract_people(v))
    elif isinstance(obj, list):
        for item in obj:
            people.extend(extract_people(item))
    return people

all_people = extract_people(data)
orcids = []
for p in all_people:
    orcid_id = p.get("@id")
    if orcid_id:
        orcids.append(orcid_id.split("/")[-1])

headers = {
    "Accept": "application/json",
    "User-Agent": "Mozilla/5.0"
}

counts = []
for orcid in orcids:
    url = f"https://pub.orcid.org/v3.0/{orcid}/works"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=10) as response:
        data_json = json.loads(response.read().decode())
        groups = data_json.get("group", [])
        pre_2020_count = 0
        for g in groups:
            for s in g.get("work-summary", []):
                pub_date = s.get("publication-date")
                if pub_date and pub_date.get("year") and pub_date["year"].get("value"):
                    y = int(pub_date["year"]["value"])
                    if y < 2020:
                        pre_2020_count += 1
                        break
        counts.append(pre_2020_count)

avg = sum(counts) / len(counts)
print(f"Average: {avg}")
