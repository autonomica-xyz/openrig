
#!/usr/bin/env python3
import os,sys,re,json,time,datetime,importlib.util,sqlite3,traceback,fcntl,stat,glob,signal

B="/home/factory-user/factory-backups/20261230-round3"
s=importlib.util.spec_from_file_location("dep",B+"/deploy.py")
d=importlib.util.module_from_spec(s);s.loader.exec_module(d)
END=datetime.datetime(2026,12,30,23,0,tzinfo=d.TZ).replace(month=12,day=31,hour=7,minute=0)
ART="/home/factory-user/.factory-artifacts"
STOP=B+"/stop-waiter"
cache={}

def log(msg):
 print(d.now().isoformat()+" "+msg,flush=True)

def active_items():
 c=d.ro()
 try:
  rows=[dict(r) for r in c.execute("select qitem_id,destination_session,state,claimed_at,body,evidence_ref,evidence_ref_roots from queue_items where lower(state) in ('claimed','in-progress','in_progress')")]
  for r in rows:
   notes=[x[0] or "" for x in c.execute("select transition_note from queue_transitions where qitem_id=?",(r["qitem_id"],))]
   r["text"]="\n".join(str(r.get(k) or "") for k in ("body","evidence_ref","evidence_ref_roots"))+"\n"+"\n".join(notes)
  return rows
 finally:c.close()

def item_dirs(item,top):
 q=item["qitem_id"]
 keys={q}
 if q.startswith("qitem-"):keys.add(q[len("qitem-"):])
 if q.startswith("qitem-rigb-work-"):keys.add("rigb-"+q[len("qitem-rigb-work-"):])
 found=set()
 for n in top:
  for k in keys:
   if n==k or n.startswith(k+"-") or n.endswith("-"+k) or ("-"+k+"-") in n:
    found.add(n)
 for n in re.findall(r"(?:/home/factory-user|~)/\.factory-artifacts/([A-Za-z0-9_.@+-]+)",item["text"]):
  n=n.rstrip(".")
  if n in top:found.add(n)
 return sorted(os.path.join(ART,n) for n in found)

def scan_file_clean(p,hashes):
 try:st=os.stat(p,follow_symlinks=False)
 except FileNotFoundError:return set()
 if not stat.S_ISREG(st.st_mode):return set()
 key=(st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns)
 old=cache.get(p)
 if old and old[0]==key and old[2]==hashes:return old[1]
 found=set()
 try:
  with open(p,"rb") as f:
   tail=b""
   while True:
    chunk=f.read(1024*1024)
    if not chunk:break
    data=tail+chunk
    for h in hashes:
     if h not in found and h.encode() in data:found.add(h)
    tail=data[-63:]
 except FileNotFoundError:return set()
 cache[p]=(key,found,hashes)
 return found

def pins(items,entries):
 hashes=frozenset(e["before_sha256"] for e in entries)
 result={e["path"]:set() for e in entries}
 if not hashes:return result
 top=set(os.listdir(ART))
 scanned={}
 for item in items:
  q=item["qitem_id"]
  found={h for h in hashes if h in item["text"]}
  dirs=item_dirs(item,top)
  for base in dirs:
   if base not in scanned:
    hits=set()
    paths=[]
    if os.path.isfile(base):paths=[base]
    else:
     def onerror(err):
      if not isinstance(err,FileNotFoundError):raise err
     for root,ds,fs in os.walk(base,onerror=onerror):
      ds[:]=[x for x in ds if x not in (".git","node_modules","target",".venv","venv")]
      paths.extend(os.path.join(root,f) for f in fs)
    for p in paths:
     hits.update(scan_file_clean(p,hashes))
     if hits==set(hashes):break
    scanned[base]=hits
   found.update(scanned[base])
  for e in entries:
   if e["before_sha256"] in found:result[e["path"]].add(q)
 return result

def seats_for(p,a):
 allseats=list(a["seats"])
 if p in d.PI:return [os.path.basename(os.path.dirname(os.path.dirname(p)))]
 if p==d.LEADS[0]:return ["orchestration-lead@rigb"]
 if p==d.LEADS[1]:return ["orchestration-lead@rig-a"]
 if p in (d.COORDINATOR,d.CUST):return []
 if p.startswith(d.D+"/rigs/rigb/"):return [x for x in allseats if x.endswith("@rigb")]
 if p.startswith(d.D+"/rigs/rig-a/"):return [x for x in allseats if x.endswith("@rig-a")]
 rolemap={
  "builder":("development-builder","infrastructure-builder"),
  "qa":("quality-qa",),
  "reviewer":("review-reviewer",),
  "team-lead":("orchestration-lead",)}
 for role,prefixes in rolemap.items():
  if p==d.D+f"/agents/{role}/guidance/role.md":
   return [x for x in allseats if x.split("@")[0] in prefixes]
 return allseats

def coordinator_recent():
 newest=0
 for pattern in ("/home/factory-user/.hermes/profiles/coordinator/sessions/*.json","/home/factory-user/.hermes/profiles/coordinator/sessions/*.jsonl"):
  newest=max(newest,d.latest(pattern))
 return bool(newest and time.time()-newest<15)

def rolled_back(m,state):
 # If a previously applied file has returned to its original bytes, treat that as a rollback.
 for e in m["files"]:
  p=e["path"]
  if p in state["files"] and os.path.isfile(p) and d.sha(d.rb(p))==e["before_sha256"]:
   return p
 return None

def write_changelog(m,state,newly):
 logtxt=d.rd(B+"/CHANGELOG.md")
 head,tail=logtxt.split("## Unified diffs\n",1)
 head=re.sub(r"- Status:.*","- Status: applied %d/%d files; first write %s; last write %s."%(len(state["files"]),len(m["files"]),state["first"],state["last"]),head)
 head=re.sub(r"\n## Apply times[^\n]*\n[\s\S]*","\n",head)
 section="## Apply times (Europe/Rome, CET)\n\n"
 section+="| Applied at (CET) | File |\n|---|---|\n"
 for e in sorted(m["files"],key=lambda e:state["files"].get(e["path"],"9999")):
  p=e["path"]
  if p in state["files"]:
   t=datetime.datetime.fromisoformat(state["files"][p]).astimezone(d.TZ).strftime("%Y-%m-%d %H:%M:%S.%f %Z")
  else:t="PENDING"
  section+=f"| {t} | {p} |\n"
 out=head.rstrip()+"\n\n"+section+"\n## Unified diffs\n"+tail
 if newly:
  if "## Overnight apply log" not in out:
   out=out.rstrip()+"\n\n## Overnight apply log\n\n"
  out=out.rstrip()+"\n"+"".join(f"- {state['files'][p]} applied {p}\n" for p in newly)
 tmp=B+"/CHANGELOG.md.tmp"
 d.wt(tmp,out)
 os.replace(tmp,B+"/CHANGELOG.md")

def evaluate():
 m=json.load(open(B+"/manifest.json"))
 state=json.load(open(B+"/applied.json"))
 pending=[e for e in m["files"] if e["path"] not in state["files"]]
 items=active_items()
 pinned=pins(items,pending)
 a=d.activity()
 chosen=[];reasons={}
 recs={r["path_key"]:r for r in m["managed_records"]}
 c=d.ro()
 try:
  for e in pending:
   p=e["path"];why=[]
   if pinned.get(p):why.append("pinned by "+", ".join(sorted(pinned[p])))
   for seat in seats_for(p,a):
    age=a["seats"].get(seat)
    if age is not None and age<15:why.append(seat+" active "+str(age)+"s ago")
   if p in (d.COORDINATOR,d.CUST):
    if coordinator_recent():why.append("coordinator active recently")
    if any(i["destination_session"]=="coordinator@rig-a" for i in items):
     # Coordinator items don't necessarily pin guidance; pins above decide.
     pass
   try:
    if os.path.islink(p) or d.sha(d.rb(p))!=e["before_sha256"]:
     why.append("file changed concurrently; left untouched")
   except OSError as ex:why.append("cannot read file: "+str(ex))
   if d.sha(d.rb(B+"/staged"+p))!=e["after_sha256"]:why.append("staged checksum mismatch")
   if p in recs:
    row=c.execute("select body_sha256 from managed_block_writes where path_key=? and block_id='CULTURE.md'",(p,)).fetchone()
    if not row or row[0]!=recs[p]["before_hash"]:why.append("managed-block record changed concurrently; left untouched")
   if why:reasons[p]=why
   else:chosen.append(e)
 finally:c.close()
 return m,state,items,pending,chosen,reasons

def apply(m,state,items,chosen):
 if not chosen or os.path.exists(STOP):return []
 # Active set changed during scanning: evaluate again on the next pass.
 c=sqlite3.connect(d.DB,timeout=15)
 c.row_factory=sqlite3.Row
 applied=[]
 try:
  c.execute("BEGIN IMMEDIATE")
  current={r[0] for r in c.execute("select qitem_id from queue_items where lower(state) in ('claimed','in-progress','in_progress')")}
  previous={i["qitem_id"] for i in items}
  if current-previous:
   c.rollback()
   log("New item claimed during scan; rechecking.")
   return []
  recs={r["path_key"]:r for r in m["managed_records"]}
  for e in chosen:
   p=e["path"]
   if os.path.exists(STOP) or d.now()>=END:break
   if os.path.islink(p) or d.sha(d.rb(p))!=e["before_sha256"]:
    log("Skipped concurrent change: "+p);continue
   if p in recs:
    row=c.execute("select body_sha256 from managed_block_writes where path_key=? and block_id='CULTURE.md'",(p,)).fetchone()
    if not row or row[0]!=recs[p]["before_hash"]:
     log("Skipped changed managed record: "+p);continue
   t=d.now().isoformat()
   d.atomic(p,d.rb(B+"/staged"+p),e)
   if p in recs:
    c.execute("update managed_block_writes set body_sha256=?,written_at=? where path_key=? and block_id='CULTURE.md'",
     (recs[p]["after_hash"],datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z"),p))
   state["files"][p]=t
   state["first"]=state["first"] or t
   state["last"]=d.now().isoformat()
   d.js(B+"/applied.json.tmp",state);os.replace(B+"/applied.json.tmp",B+"/applied.json")
   applied.append(p)
  c.commit()
 finally:c.close()
 if applied:
  write_changelog(m,state,applied)
  for p in applied:log("APPLIED "+state["files"][p]+" "+p)
 return applied

def main():
 if len(sys.argv)>1 and sys.argv[1]=="--check":
  start=time.time()
  m,state,items,pending,chosen,reasons=evaluate()
  print(json.dumps({"seconds":round(time.time()-start,2),"chosen":[e["path"] for e in chosen],"waiting":reasons},indent=2))
  return
 lock=open(B+"/overnight-waiter.lock","w")
 fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 d.wt(B+"/overnight-waiter.pid",str(os.getpid())+"\n")
 log(f"Started overnight waiter pid={os.getpid()}; ends {END.isoformat()} or when all files are applied.")
 last=None;heartbeat=0
 while d.now()<END:
  try:
   if os.path.exists(STOP):
    log("stop-waiter present; exiting.");return
   m=json.load(open(B+"/manifest.json"));state=json.load(open(B+"/applied.json"))
   rbk=rolled_back(m,state)
   if rbk:
    log("Previously applied file restored to original; exiting: "+rbk);return
   if len(state["files"])==len(m["files"]):
    log("All files applied; exiting.");return
   m,state,items,pending,chosen,reasons=evaluate()
   # Only log state changes, ignoring fluctuating age values.
   stable={p:[re.sub(r" active \d+s ago"," active",x) for x in why] for p,why in reasons.items()}
   if stable!=last or time.time()-heartbeat>3600:
    log("Waiting: "+json.dumps(stable,sort_keys=True))
    last=stable;heartbeat=time.time()
   apply(m,state,items,chosen)
  except Exception:
   log("ERROR; will retry:\n"+traceback.format_exc())
  for _ in range(10):
   if os.path.exists(STOP):break
   time.sleep(1)
 log("Deadline reached; exiting.")

if __name__=="__main__":main()
