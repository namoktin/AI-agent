
import requests

url = "https://en.wikipedia.org/w/api.php"
session = requests.Session()
# Use User-Agent as required by Wikipedia API guidelines
headers = {"User-Agent": "AutonomousAgent/1.0 (contact@example.com)"}

params = {
    "action": "query",
    "titles": "Antidisestablishmentarianism",
    "prop": "revisions",
    "rvlimit": "500",
    "rvprop": "timestamp",
    "rvstart": "2023-06-30T23:59:59Z",
    "rvdir": "older",
    "format": "json"
}

count = 0
while True:
    res = session.get(url, params=params, headers=headers).json()
    pages = res.get("query", {}).get("pages", {})
    for page_id in pages:
        if "revisions" in pages[page_id]:
            revs = pages[page_id]["revisions"]
            count += len(revs)
            print(f"Fetched batch, current count: {count}, oldest in batch: {revs[-1]['timestamp']}")
    if "continue" in res:
        params["rvcontinue"] = res["continue"]["rvcontinue"]
    else:
        break

print(f"TOTAL_EDITS_EXACT: {count}")
