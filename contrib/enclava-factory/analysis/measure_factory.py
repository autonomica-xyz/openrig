
#!/usr/bin/env python3
"""Read-only comparison of Enclava factory metrics across time windows.

Example:
  python3 -B /home/factory-user/factory-backups/measure_factory.py \
    --window '2026-12-30 06:23' '2026-12-30 21:20' \
    --window '2026-12-30 21:20' now

Windows are [start, end). Times without an offset are Europe/Rome.
With no arguments, compares round 2 and round 3 using the recorded apply time.

Definitions:
- Closed: first transition to done or handed-off, grouped by destination seat.
- Claim: first in-progress transition by the destination seat with a note starting "claimed".
- Stops: worker/lead transition notes mentioning STOP/STOPPED or an administrative
  hand-back/stop/return/cancellation (case-insensitive). coordinator and system actors excluded.
- Stall recoveries: newly created qitem-recovery-* items.
- Identity-only: assistant messages whose tool calls are all rig whoami or owned-queue checks.
- Tokens: input + output + cache reads + cache writes; Claude message IDs are deduplicated.
- Pre-stop: each seat's messages within 10 minutes before a broad stop/interruption note,
  counted once even when windows overlap.
- Failed wakes: failed watchdog deliveries to coordinator.
- Mode 664: current regular files under the factory artifacts directory whose ctime is
  in the window. Historical permissions cannot be reconstructed after later changes.
"""
import os,sys,re,json,glob,sqlite3,argparse,statistics,bisect,stat,shlex
from datetime import datetime,timezone,timedelta
from zoneinfo import ZoneInfo
from collections import defaultdict,Counter

TZ=ZoneInfo("Europe/Rome")
UTC=timezone.utc
DB="/home/factory-user/.openrig/openrig.sqlite"
RIGS=("rigb","rig-a")
STOP=re.compile(r"\bSTOP(?:PED)?\b|administrative (?:hand-?back|stop|return|cancellation)",re.I)
BROAD=re.compile(r"(\bSTOP(?:PED)?\b|administrative hand-?back|administrative stop|no technical work|no code|cannot index|indentationerror|ast\.parse|typeerror|syntaxerror|pipefail|bad sort|identity|guard\s*\d+|mode\s*664|umask|inert boundary|restore-uptake|compaction|compacted|superseded|stale head|head moved|Studio|Done button|BLOCKED\.)",re.I)

def parse(s):
 if s=="now":return datetime.now(UTC).timestamp()
 if isinstance(s,(int,float)):return s/1000 if s>1e12 else float(s)
 d=datetime.fromisoformat(str(s).replace("Z","+00:00"))
 if d.tzinfo is None:d=d.replace(tzinfo=TZ)
 return d.timestamp()

def local(t):return datetime.fromtimestamp(t,TZ).strftime("%Y-%m-%d %H:%M:%S %Z")
def iso(t):return datetime.fromtimestamp(t,UTC).strftime("%Y-%m-%dT%H:%M:%S")
def rig(s):
 s=str(s or "")
 r=s.rsplit("@",1)[-1] if "@" in s else ""
 return r if r in RIGS else None
def worker(s):
 return rig(s) is not None and not str(s).startswith("coordinator@")
def div(a,b):return a/b if b else None
def pct(a,b):return round(100*a/b,1) if b else None

def percentile(xs,p):
 if not xs:return None
 xs=sorted(xs)
 k=(len(xs)-1)*p
 lo=int(k);hi=min(lo+1,len(xs)-1)
 return xs[lo]+(xs[hi]-xs[lo])*(k-lo)

def identity_call(c):
 name=str(c.get("name") or "")
 args=c.get("arguments",c.get("input",{})) or {}
 if isinstance(args,str):
  try:args=json.loads(args)
  except Exception:return False
 if not isinstance(args,dict):return False
 if "whoami" in name.lower():return True
 if name.lower() not in ("bash","shell","exec","exec_command","run_command"):
  return False
 cmd=args.get("command")
 if not isinstance(cmd,str):return False
 cmd=cmd.strip()
 # Split only simple command sequences; reject pipelines or additional work.
 cmd=re.sub(r"\s*\|\s*(?:python3\s+(?:-B\s+|-IB\s+)?)?/opt/example-factory/library/department/tools/factory_prep\.py\s+display(?:\s+--limit\s+\d+)?\s*$","",cmd)
 if "|" in cmd or ">" in cmd or "<" in cmd or "$(" in cmd or chr(96) in cmd:return False
 parts=[x.strip() for x in re.split(r"&&|;|\n",cmd) if x.strip()]
 if not parts:return False
 for part in parts:
  try:words=shlex.split(part)
  except ValueError:return False
  if words[:2]==["rig","whoami"]:continue
  if words[:3]==["rig","queue","list"] and "--owned" in words:continue
  return False
 return True

TS=re.compile(rb'"timestamp"\s*:\s*"([^"]+)"')

def load_messages(windows,warnings):
 lo=min(a for a,b in windows)
 hi=max(b for a,b in windows)
 files=[]
 for p in glob.glob("/home/factory-user/.openrig/state/pi/*/sessions/**/*.jsonl",recursive=True):
  seat=p.split("/state/pi/",1)[1].split("/",1)[0]
  if rig(seat):files.append((seat,p,False))
 for r,d in [("rigb","-opt-example-factory-library-department-rigs-rigb-lead"),("rig-a","-opt-example-factory-library-department-rigs-rig-a")]:
  for p in glob.glob("/home/factory-user/.claude/projects/"+d+"/**/*.jsonl",recursive=True):
   files.append(("orchestration-lead@"+r,p,True))
 messages={}
 for seat,p,claude in files:
  try:
   if os.path.getmtime(p)<lo:continue
   with open(p,"rb") as f:
    for n,line in enumerate(f):
     if b'"assistant"' not in line or b'"usage"' not in line:continue
     mt=TS.search(line)
     if mt:
      try:
       hint=parse(mt.group(1).decode())
       if not any(a<=hint<b for a,b in windows):continue
      except Exception:pass
     try:d=json.loads(line)
     except Exception:
      warnings["malformed_log_lines"]+=1;continue
     m=d.get("message")
     if not isinstance(m,dict) or m.get("role")!="assistant":continue
     u=m.get("usage")
     if not isinstance(u,dict):continue
     try:t=parse(d.get("timestamp") or m.get("timestamp"))
     except Exception:continue
     if not any(a<=t<b for a,b in windows):continue
     if claude:
      tokens=sum(int(u.get(k) or 0) for k in ("input_tokens","output_tokens","cache_read_input_tokens","cache_creation_input_tokens"))
     else:
      tokens=sum(int(u.get(k) or 0) for k in ("input","output","cacheRead","cacheWrite"))
     calls=[x for x in (m.get("content") or []) if isinstance(x,dict) and x.get("type") in ("toolCall","tool_use")] if isinstance(m.get("content"),list) else []
     calls=[{"name":x.get("name"),"arguments":x.get("arguments",x.get("input",{}))} for x in calls]
     if claude:mid=m.get("id") or d.get("uuid") or (p+":"+str(n))
     else:mid=m.get("responseId") or d.get("id") or (p+":"+str(n))
     key=(seat,claude,str(mid))
     if key in messages:
      old=messages[key]
      old["tokens"]=max(old["tokens"],tokens)
      old["t"]=min(old["t"],t)
      for call in calls:
       if call not in old["calls"]:old["calls"].append(call)
     else:
      messages[key]={"seat":seat,"t":t,"tokens":tokens,"calls":calls}
  except OSError as e:
   warnings["unreadable_log_files"]+=1
 out=defaultdict(list)
 for m in messages.values():
  m["identity"]=bool(m["calls"]) and all(identity_call(c) for c in m["calls"])
  del m["calls"]
  out[m["seat"]].append(m)
 for s in out:out[s].sort(key=lambda m:m["t"])
 return out

def load_db():
 c=sqlite3.connect("file:"+DB+"?mode=ro",uri=True,timeout=15)
 c.row_factory=sqlite3.Row
 c.execute("PRAGMA query_only=ON")
 return c

def queue_data(c):
 items={r["qitem_id"]:dict(r) for r in c.execute("select qitem_id,ts_created,destination_session,state,claimed_at,summary from queue_items")}
 claims={};closes={}
 transitions=[]
 for r in c.execute("select transition_id,qitem_id,ts,state,transition_note,actor_session from queue_transitions order by transition_id"):
  q=r["qitem_id"];it=items.get(q)
  note=r["transition_note"] or ""
  actor=r["actor_session"] or ""
  if it and q not in claims and actor==it["destination_session"] and r["state"]=="in-progress" and note.lower().startswith("claimed"):
   claims[q]=parse(r["ts"])
  if q not in closes and r["state"] in ("done","handed-off"):
   closes[q]=parse(r["ts"])
  if worker(actor) and (STOP.search(note) or BROAD.search(note)):
   transitions.append(dict(t=parse(r["ts"]),q=q,actor=actor,stop=bool(STOP.search(note)),broad=bool(BROAD.search(note))))
 return items,claims,closes,transitions

def artifacts(windows):
 counts=[0 for _ in windows];paths=[set() for _ in windows]
 for root,dirs,fs in os.walk("/home/factory-user/.factory-artifacts"):
  for f in fs:
   p=os.path.join(root,f)
   try:st=os.lstat(p)
   except OSError:continue
   if stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode)==0o664:
    for i,(a,b) in enumerate(windows):
     if a<=st.st_ctime<b:
      counts[i]+=1;paths[i].add(p)
 return [{"count":counts[i],"paths":sorted(paths[i])[:20]} for i in range(len(windows))]

def measure(a,b,c,qd,msgs,art,top):
 items,claims,closes,transitions=qd
 hours=(b-a)/3600
 result={"start":local(a),"end":local(b),"hours":round(hours,3),"rigs":{}}
 for group in (*RIGS,"total"):
  def belongs(s):return worker(s) if group=="total" else (worker(s) and rig(s)==group)
  def itemgroup(it):
   s=it["destination_session"]
   if group=="total":return worker(s)
   return worker(s) and rig(s)==group
  stops=[x for x in transitions if x["stop"] and a<=x["t"]<b and belongs(x["actor"])]
  broad=[x for x in transitions if x["broad"] and a<=x["t"]<b and belongs(x["actor"])]
  closed=[]
  for q,t in closes.items():
   it=items.get(q)
   if it and a<=t<b and itemgroup(it):
    claim=claims.get(q)
    duration=(t-claim)/60 if claim is not None and t>=claim else None
    closed.append(dict(id=q,seat=it["destination_session"],minutes=duration,summary=(it["summary"] or "")[:140]))
  durations=[x["minutes"] for x in closed if x["minutes"] is not None]
  recoveries=sum(1 for q,it in items.items() if q.startswith("qitem-recovery-") and itemgroup(it) and a<=parse(it["ts_created"])<b)
  events=defaultdict(list)
  for x in broad:events[x["actor"]].append(x["t"])
  for s in events:events[s].sort()
  total_msg=total_tok=id_msg=id_tok=pre_msg=pre_tok=0
  for s,ms in msgs.items():
   if not belongs(s):continue
   ev=events.get(s,[])
   for m in ms:
    if not a<=m["t"]<b:continue
    total_msg+=1;total_tok+=m["tokens"]
    if m["identity"]:
     id_msg+=1;id_tok+=m["tokens"]
    j=bisect.bisect_left(ev,m["t"])
    if j<len(ev) and ev[j]-m["t"]<=600:
     pre_msg+=1;pre_tok+=m["tokens"]
  med=statistics.median(durations) if durations else None
  p90=percentile(durations,.9)
  slow=sorted([x for x in closed if x["minutes"] is not None],key=lambda x:x["minutes"],reverse=True)[:top]
  for x in slow:x["minutes"]=round(x["minutes"],1)
  result["rigs"][group]={
   "closed_items":len(closed),
   "items_per_hour":round(len(closed)/hours,2),
   "stops":len(stops),
   "stops_per_closed_item":round(len(stops)/len(closed),2) if closed else None,
   "stall_recoveries":recoveries,
   "stall_recoveries_per_hour":round(recoveries/hours,2),
   "claim_to_close_median_min":round(med,1) if med is not None else None,
   "claim_to_close_p90_min":round(p90,1) if p90 is not None else None,
   "timed_closed_items":len(durations),
   "assistant_messages":total_msg,
   "identity_only_messages":id_msg,
   "identity_only_message_pct":pct(id_msg,total_msg),
   "total_tokens":total_tok,
   "identity_only_token_pct":pct(id_tok,total_tok),
   "pre_stop_10min_tokens":pre_tok,
   "pre_stop_10min_token_pct":pct(pre_tok,total_tok),
   "pre_stop_10min_messages":pre_msg,
   "pre_stop_10min_message_pct":pct(pre_msg,total_msg),
   "slowest_items":slow}
 fails=0
 for r in c.execute("select evaluated_at,delivery_status from watchdog_history where delivery_target_session like 'coordinator@%'"):
  if (r["delivery_status"] or "").lower()=="failed" and a<=parse(r["evaluated_at"])<b:fails+=1
 result["failed_wakes_to_coordinator"]=fails
 result["new_664_files"]=art
 return result

def main():
 ap=argparse.ArgumentParser(description=__doc__,formatter_class=argparse.RawDescriptionHelpFormatter)
 ap.add_argument("--window",nargs=2,action="append",metavar=("START","END"),help="Time window; repeat for each window")
 ap.add_argument("--json",action="store_true",help="Print JSON")
 ap.add_argument("--top",type=int,default=5,help="Number of slowest items per rig")
 ap.add_argument("--db-only",action="store_true",help=argparse.SUPPRESS)
 args=ap.parse_args()
 if args.window:windows=[(parse(a),parse(b)) for a,b in args.window]
 else:
  path="/home/factory-user/factory-backups/20261230-round3/applied.json"
  if os.path.exists(path):
   applied=json.load(open(path));cut=parse(applied.get("last") or applied["first"])
   windows=[(parse("2026-12-30 06:23"),parse(applied["first"])),(cut,parse("now"))]
  else:windows=[(parse("2026-12-29 15:00"),parse("2026-12-29 22:33")),(parse("2026-12-30 06:23"),parse("now"))]
 for a,b in windows:
  if b<=a:ap.error("Each window end must be after its start")
 warnings=Counter()
 c=load_db()
 try:
  c.execute("BEGIN")
  qd=queue_data(c)
  msgs={} if args.db_only else load_messages(windows,warnings)
  arts=artifacts(windows)
  results=[measure(a,b,c,qd,msgs,arts[i],args.top) for i,(a,b) in enumerate(windows)]
 finally:c.close()
 if args.json:
  print(json.dumps({"windows":results,"warnings":dict(warnings)},indent=2,ensure_ascii=False));return
 for i,r in enumerate(results,1):
  print("Window %d: %s -> %s (%.2f h)"%(i,r["start"],r["end"],r["hours"]))
  rows=[
   ("Closed items","closed_items"),("Items/hour","items_per_hour"),
   ("Stops","stops"),("Stops/closed item","stops_per_closed_item"),
   ("Stall recoveries","stall_recoveries"),("Stall recoveries/hour","stall_recoveries_per_hour"),
   ("Median claim-to-close (min)","claim_to_close_median_min"),("P90 claim-to-close (min)","claim_to_close_p90_min"),
   ("Identity-only messages (%)","identity_only_message_pct"),("Identity-only tokens (%)","identity_only_token_pct"),
   ("Total tokens","total_tokens"),("Tokens in 10 min before stop","pre_stop_10min_tokens"),
   ("Pre-stop tokens (%)","pre_stop_10min_token_pct"),("Pre-stop messages (%)","pre_stop_10min_message_pct")]
  print("%-32s %14s %14s %14s"%("Metric","rigb","rig-a","total"))
  for label,k in rows:
   vals=["n/a" if r["rigs"][g][k] is None else str(r["rigs"][g][k]) for g in (*RIGS,"total")]
   print("%-32s %14s %14s %14s"%(label,*vals))
  print("Failed wakes to coordinator:",r["failed_wakes_to_coordinator"])
  print("New artifact files with mode 664 (by ctime):",r["new_664_files"]["count"])
  for p in r["new_664_files"]["paths"]:print("  ",p)
  print("Slowest closed items:")
  for x in r["rigs"]["total"]["slowest_items"]:
   print("  %.1f min | %s | %s | %s"%(x["minutes"],x["seat"],x["id"],x["summary"].replace("\n"," ")))
  print()
 if warnings:print("Warnings:",dict(warnings),file=sys.stderr)

if __name__=="__main__":main()
