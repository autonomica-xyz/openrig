import json,glob,os,collections,datetime
base="/home/factory-user/.openrig/state/pi"
cut=datetime.datetime(2026,12,31,6,0,tzinfo=datetime.timezone.utc)
def ts(s):
    try: return datetime.datetime.fromisoformat(s.replace("Z","+00:00"))
    except: return None
ct=collections.Counter()
hits=collections.Counter()
import re
pat=re.compile(r"(devin/[a-z0-9.\-]+|grok-[0-9.]+|claude-[a-z0-9.\-]+|opus-[0-9.]+|fable-[0-9.]+|sonnet-[0-9.]+|glm-4\.[0-9]+|swe-2[a-z0-9\-]*)", re.I)
for seat in sorted(os.listdir(base)):
    for f in sorted(glob.glob(base+"/"+seat+"/sessions/*.jsonl")):
        if os.path.getmtime(f) < cut.timestamp(): continue
        for line in open(f,errors="replace"):
            try: e=json.loads(line)
            except: continue
            t=ts(e.get("timestamp",""))
            if not t or t<cut: continue
            if e.get("type")=="custom":
                ct[(seat,e.get("customType"))]+=1
                d=json.dumps(e.get("data"))
                for mm in set(pat.findall(d)):
                    hits[(seat,"custom:"+str(e.get("customType")),mm)]+=1
            m=e.get("message")
            if isinstance(m,dict):
                s=json.dumps({k:v for k,v in m.items() if k in ("errorMessage","model","provider","responseModel")})
                for mm in set(pat.findall(s)):
                    hits[(seat,"msg:"+str(m.get("role")),mm)]+=1
for k,v in sorted(ct.items()): print(v,k)
print("---- hits")
for k,v in sorted(hits.items()): print(v,k)
