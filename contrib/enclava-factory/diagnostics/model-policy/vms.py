import json,glob,os,collections,datetime
base="/home/factory-user/.openrig/state/pi"
cut=datetime.datetime(2026,12,31,6,0,tzinfo=datetime.timezone.utc)
def ts(s):
    try: return datetime.datetime.fromisoformat(s.replace("Z","+00:00"))
    except: return None
def cet(d): return (d+datetime.timedelta(hours=1)).strftime("%H:%M:%S")
shapes=collections.Counter()
for seat in sorted(os.listdir(base)):
    agg=collections.defaultdict(list)
    for f in sorted(glob.glob(base+"/"+seat+"/sessions/*.jsonl")):
        if os.path.getmtime(f) < cut.timestamp(): continue
        for line in open(f,errors="replace"):
            try: e=json.loads(line)
            except: continue
            if e.get("type")!="custom" or e.get("customType")!="pi.virtual-model-state": continue
            t=ts(e.get("timestamp",""))
            if not t or t<cut: continue
            d=e.get("data")
            shapes[json.dumps(sorted(d.keys())) if isinstance(d,dict) else type(d).__name__]+=1
            st=d.get("state",d) if isinstance(d,dict) else {}
            key=(d.get("provider"), d.get("modelId") or d.get("id"), st.get("provider"), st.get("modelKey"), tuple(sorted((st.get("until") or {}).keys())) if isinstance(st,dict) else None)
            agg[key].append(t)
    print("=====",seat)
    for k,v in agg.items(): print("  ",k,"n=",len(v),cet(min(v)),"-",cet(max(v)))
print(shapes)
