import json,glob,re,collections
pat=re.compile(r'(devin/[a-z0-9.\-]+|grok-4-7|claude-sonnet-5-6|"provider":"omp")', re.I)
for f in sorted(glob.glob("/home/factory-user/.openrig/state/pi/*/sessions/*.jsonl")):
    c=collections.Counter()
    for line in open(f,errors="replace"):
        ms=set(x.lower() for x in pat.findall(line))
        if not ms: continue
        try:
            e=json.loads(line); role=(e.get("message") or {}).get("role") if isinstance(e.get("message"),dict) else e.get("type")
        except: role="?"
        for m in ms: c[(m,role)]+=1
    if c:
        print(f.split("/sessions/")[0].split("/")[-1], f.split("/sessions/")[1][:19], dict(c))
