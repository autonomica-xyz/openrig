import json,glob,re
pat=re.compile(r'devin/swe-2|claude-sonnet-5-6|grok-4\.7', re.I)
for f in sorted(glob.glob("/home/factory-user/.openrig/state/pi/quality-qa@rig-a/sessions/2026-12-31*.jsonl")):
    for line in open(f,errors="replace"):
        if not pat.search(line): continue
        e=json.loads(line)
        m=e.get("message") if isinstance(e.get("message"),dict) else {}
        role=m.get("role")
        if role!="assistant": continue
        txt=json.dumps(m.get("content"))
        for mm in pat.finditer(txt):
            print(f[-60:-41], e.get("timestamp","")[11:19], "provider=",m.get("provider"),"model=",m.get("model"), "|", txt[max(0,mm.start()-120):mm.end()+80].replace("\\n"," "))
            break
