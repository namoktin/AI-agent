import json

with open(r'C:\Users\Nam\Desktop\AI agent\memory\checkpoints\cp_gaia_bec74516-02fc-48dc-b202-55e78d0e17cf.json', encoding='utf-8') as f:
    cp = json.load(f)

sd = cp.get('stageData', {})
if 'specialists' in sd:
    specs = sd['specialists'] if isinstance(sd['specialists'], list) else sd['specialists'].get('specialistResults', [])
    for sr in specs:
        print(f"=== Agent: {sr.get('agent')} ===")
        print('Resp:', str(sr.get('response', ''))[-400:])

if 'consensus' in sd:
    print('=== Consensus ===')
    print(str(sd['consensus'])[:600])
