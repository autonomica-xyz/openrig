import json,glob,os,collections,datetime,sys
base="/home/factory-user/.openrig/state/pi"
cut=datetime.datetime(2026,12,31,6,0,tzinfo=datetime.timezone.utc)  # 07:00 CET
def ts(s):
    try: return datetime.datetime.fromisoformat(s.replace("Z","+00:00"))
    except: return None
def cet(d): return (d+datetime.timedelta(hours=1)).strftime("%H:%M:%S")
types=collections.Counter()
for seat in sorted(os.listdir(base)):
    files=sorted(glob.glob(base+"/"+seat+"/sessions/*.jsonl"))
    agg=collections.defaultdict(list)
    changes=[]
    for f in files:
        if os.path.getmtime(f) < cut.timestamp()-3600*24: continue
        for line in open(f,errors="replace"):
            try: e=json.loads(line)
            except: continue
            types[e.get("type")]+=1
            t=ts(e.get("timestamp","")) if isinstance(e.get("timestamp"),str) else None
            if e.get("type")=="model_change":
                if t and t>=cut: changes.append((cet(t),e.get("provider"),e.get("modelId")))
            m=e.get("message") if isinstance(e.get("message"),dict) else None
            if m and m.get("role")=="assistant":
                mt=ts(m.get("timestamp")) if isinstance(m.get("timestamp"),str) else t
                if not mt or mt<cut: continue
                k=(m.get("provider"),m.get("model"),m.get("responseModel"))
                agg[k].append((mt,m.get("stopReason"),os.path.basename(f)[:19]))
    print("=====",seat)
    for k,v in sorted(agg.items(),key=lambda kv: kv[1][0][0]):
        stops=collections.Counter(x[1] for x in v)
        print("  ",k,"n=",len(v),"first",cet(v[0][0]),"last",cet(v[-1][0]),dict(stops))
    if changes:
        c=collections.Counter((p,m) for _,p,m in changes)
        print("   model_change:",dict(c))
        print("   first/last changes:",changes[:3],changes[-3:])
print(types)
