python3 - <<'EOF'
import json,glob,os,re,collections
seats=sorted(os.listdir("/home/factory-user/.openrig/state/pi"))
tot=collections.Counter(); simple=collections.Counter(); kinds=collections.Counter()
turns_by_seat={}
for s in seats:
    turns=[]
    cur=None
    for f in sorted(glob.glob("/home/factory-user/.openrig/state/pi/%s/sessions/*.jsonl"%s), key=os.path.getmtime):
        if os.path.getmtime(f) < 1766700000: continue
        with open(f,errors="ignore") as fh:
            for line in fh:
                try: e=json.loads(line)
                except: continue
                ts=e.get("timestamp","")
                if not ("2026-12-29T23:00" <= ts < "2026-12-31T23:00"): continue
                m=e.get("message") or {}
                if e.get("type")!="message": continue
                role=m.get("role")
                if role=="user":
                    c=m.get("content")
                    txt=c if isinstance(c,str) else " ".join(x.get("text","") for x in c if isinstance(x,dict))
                    cur={"seat":s,"text":txt,"calls":0,"tools":collections.Counter(),"asst":0,"day":ts[:10]}
                    turns.append(cur)
                elif role=="assistant" and cur is not None:
                    cur["asst"]+=1
                    c=m.get("content")
                    if isinstance(c,list):
                        for x in c:
                            if isinstance(x,dict) and x.get("type")=="toolCall":
                                cur["calls"]+=1
                                cur["tools"][x.get("name") or x.get("toolName")]+=1
    turns_by_seat[s]=turns

def classify(t):
    txt=t["text"]
    low=txt.lower()
    if re.search(r"watchdog|wake timer|periodic-reminder|parked-owner|queue inbox check|reminder", low): return "watchdog/reminder"
    if re.search(r"recovery row|checked on|stalled|turn failure|custody", low): return "recovery/stall check"
    if re.search(r"re-?park|recheck|merge state|is .* merged|poll", low): return "recheck/poll"
    return "work"

for s,turns in turns_by_seat.items():
    n=len(turns)
    if n==0: continue
    c=collections.Counter()
    sm=0
    calls=[]
    for t in turns:
        k=classify(t); c[k]+=1
        # simple = daemon/watchdog prompt kinds, or very short turns (<=3 tool calls) that are not edits
        edits=sum(v for kk,v in t["tools"].items() if kk and kk.lower() in ("edit","write"))
        is_simple = k!="work" or (t["calls"]<=3 and edits==0)
        if is_simple: sm+=1
        calls.append(t["calls"])
    edits_turns=sum(1 for t in turns if any((kk or "").lower() in ("edit","write") for kk in t["tools"]))
    print(s, "turns",n, "simple",sm, "%.0f%%"%(100*sm/n), dict(c), "turns_with_edit/write",edits_turns, "median_toolcalls", sorted(calls)[n//2])
    tot[s]=n
EOF