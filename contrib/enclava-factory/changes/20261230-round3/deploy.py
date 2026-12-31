
import os,re,sys,json,glob,hashlib,shutil,sqlite3,datetime,subprocess,difflib,tempfile,stat,time
from zoneinfo import ZoneInfo
TZ=ZoneInfo("Europe/Rome")
B="/home/factory-user/factory-backups/20261230-round3"
D="/opt/example-factory/library/department"
DB="/home/factory-user/.openrig/openrig.sqlite"
CULT=[D+f"/rigs/{r}/CULTURE.md" for r in ("rigb","rig-a")]
LEADS=[D+"/rigs/rigb/lead/CLAUDE.md",D+"/rigs/rig-a/CLAUDE.md"]
PI=sorted(glob.glob("/home/factory-user/.openrig/state/pi/*/agent/AGENTS.md"))
ROLES=[D+f"/agents/{r}/guidance/role.md" for r in ("builder","reviewer","qa","team-lead")]
COORDINATOR="/home/factory-user/.hermes/profiles/coordinator/skills/coordination/rigb-director/SKILL.md"
CUST="/home/factory-user/.hermes/profiles/coordinator/skills/coordination/rigb-director/references/custody.md"
TARGETS=CULT+LEADS+PI+[D+"/DEPARTMENT.md",D+"/rigs/rigb/README.md"]+ROLES+[COORDINATOR,CUST]
SHORT=("**Identity:** Only after start, restore, compaction or long idle: run `rig whoami --json`, then `rig queue list --owned --json`. "
"On pickup, check both together: `rig whoami --json && rig queue list --owned --json`. "
"Unchecked local-only work: note the lapse, check and continue; keep work and don't stall peers. "
"Stop only if a wrong identity/owner published or changed something. "
"Use `factory_prep.py` (ignore display-only errors); artifacts 0700/0600; Studio gates: named choices.\n\n")
FULL=("Run `rig whoami --json` alone, then `rig queue list --owned --json`, only after a seat start, restore, compaction, or a wake from long idle. "
"On an ordinary pickup, verify identity and assignment together in one step (`rig whoami --json && rig queue list --owned --json`). "
"If you ran a command before checking identity and nothing was published, pushed, commented, or state-changed, record the lapse in your notes, do the check, and continue; do not discard work, stop, or stall a paired seat. "
"Treat an identity-order lapse as fatal only if something was published or changed under the wrong identity or ownership.")

def now():return datetime.datetime.now(TZ)
def sha(b):return hashlib.sha256(b).hexdigest()
def rb(p):
 with open(p,"rb") as f:return f.read()
def rd(p):return rb(p).decode("utf-8")
def wb(p,b,mode=0o600):
 os.makedirs(os.path.dirname(p),exist_ok=True)
 with open(p,"wb") as f:
  f.write(b);f.flush();os.fsync(f.fileno())
 os.chmod(p,mode)
def wt(p,t,mode=0o600):wb(p,t.encode(),mode)
def js(p,o):wt(p,json.dumps(o,indent=2,ensure_ascii=False)+"\n")
def rep(t,a,b):
 assert t.count(a)==1,(a,t.count(a))
 return t.replace(a,b,1)
BLOCK=r"(<!-- BEGIN OpenRig MANAGED BLOCK: CULTURE\.md -->)([\s\S]*?)(<!-- END OpenRig MANAGED BLOCK: CULTURE\.md -->)"
def body(t):
 ms=list(re.finditer(BLOCK,t))
 return ms[0].group(2) if len(ms)==1 else None
def bhash(t):
 b=body(t)
 return None if b is None else sha(re.sub(r"^\n+|\n+$","",b.replace("\r\n","\n")).encode())

def transform(p,t):
 if p in CULT+LEADS+PI:
  assert t.startswith("## Identity-first rule"),p
  m=re.search(r"\n\n(?=# |<!-- BEGIN OpenRig)",t)
  old=t[:m.start()+2]
  assert old.splitlines()[0].startswith("## Identity-first rule") and "4. **Private artifacts" in old
  if p in PI:
   n=t.count(old)
   assert n==(2 if "@rigb/" in p else 1),(p,n)
   t=t[len(old):]
   marker="<!-- BEGIN OpenRig MANAGED BLOCK: CULTURE.md -->\n"
   assert t.count(marker)==1
   if "@rigb/" in p:t=rep(t,marker+old,marker+SHORT)
   else:t=rep(t,marker,marker+SHORT)
  else:t=SHORT+t[len(old):]
  a="**Queue only.** Run `rig whoami --json` first, including after recovery."
  if a in t:t=rep(t,a,"**Queue only.** Verify identity using the identity rule in this rig's CULTURE.md.")
 elif p==D+"/DEPARTMENT.md":
  a=[l for l in t.splitlines() if l.startswith("- **Identity-first after compaction/restore/wake:**")]
  assert len(a)==1
  t=rep(t,a[0],"- **Identity checks:** "+FULL)
 elif p in ROLES:
  t=rep(t,"After any pickup, wake, restore, split, or compaction, run `rig whoami --json` alone first, then `rig queue list --owned --json`, before reading guidance.",FULL)
 elif p==D+"/rigs/rigb/README.md":
  t=rep(t,"After any pickup, wake, restore, split, or compaction, every seat runs `rig whoami --json` alone first, then `rig queue list --owned --json` before reading guidance or repo files.",FULL)
  t=rep(t,"## Shared preparation helper & identity-first rule","## Shared preparation helper & identity checks")
 elif p==COORDINATOR:
  t=rep(t,"Identity first on pickup, wake, restore, split or compaction: workers run `rig whoami --json` alone, verify seat, then `rig queue list --owned --json` separately before any saved action.","Worker identity checks: "+FULL)
 elif p==CUST:
  t=rep(t,"At pickup, wake, restore, split or compaction, put `rig whoami --json` alone first in worker continuity. Verify the seat, then run `rig queue list --owned --json` separately before any saved read. On a stop compare actual call order, exit status, stderr and signed histories.",FULL+" On a stop compare actual call order, exit status, stderr and signed histories.")
  t=rep(t,"For an identity-order lapse, verify the native event immediately after compaction and which premature inputs were later used. A correct later wake does not requalify them.",
   "For an identity-order lapse, follow the identity checks in DEPARTMENT.md: if nothing was published, pushed, commented, or state-changed, record the lapse, verify identity and assignment, and continue without discarding work or stalling the paired seat. Stop only if something was published or changed under the wrong identity or ownership.")
  t=rep(t,"A matching checksum cannot release a build whose handoff or sealing preceded the identity checks. Keep the observations as history only, exclude that output from acceptance and preserve the original evidence.",
   "A matching checksum alone does not establish identity or custody. If a handoff or sealing preceded the identity checks but remained local and nothing was published or state-changed, record the lapse, verify identity and assignment, and continue. If something was published or changed under the wrong identity or ownership, stop, keep the observations as history only, exclude that output from acceptance and preserve the original evidence.")
 else:raise Exception(p)
 if p in [D+"/DEPARTMENT.md",COORDINATOR]+ROLES:
  t=rep(t,FULL,FULL+' This identity rule supersedes older instructions in existing queue orders or OpenRig startup guidance that require separate identity checks on every pickup or wake. Coordinators should use this rule when writing new orders.')
 assert "## Identity-first rule" not in t,p
 if p in CULT+LEADS+PI:assert t.count(SHORT)==1,p
 assert b"\x00" not in t.encode()
 return t

def ro():
 c=sqlite3.connect("file:"+DB+"?mode=ro",uri=True,timeout=10);c.row_factory=sqlite3.Row
 return c

def latest(pattern):
 fs=[p for p in glob.glob(pattern,recursive=True) if os.path.isfile(p)]
 return max([os.path.getmtime(p) for p in fs],default=0)

def activity():
 c=ro()
 active=[dict(r) for r in c.execute("select qitem_id,destination_session,state,claimed_at,ts_updated from queue_items where lower(state) in ('claimed','in-progress','in_progress')")]
 usage={}
 for r in c.execute("select seat_session,max(entry_timestamp) from pi_usage_entries group by seat_session"):
  usage[r[0]]=r[1]
 # Context samples provide recent activity for Claude leads.
 for r in c.execute("select session_name,transcript_path from context_usage"):
  pass
 c.close()
 seats={}
 for p in glob.glob("/home/factory-user/.openrig/state/pi/*"):
  s=os.path.basename(p)
  if os.path.isdir(p):
   seats[s]=latest(p+"/sessions/**/*.jsonl")
 for s,d in [("orchestration-lead@rigb","-opt-example-factory-library-department-rigs-rigb-lead"),("orchestration-lead@rig-a","-opt-example-factory-library-department-rigs-rig-a")]:
  seats[s]=latest("/home/factory-user/.claude/projects/"+d+"/**/*.jsonl")
 c=ro()
 for r in c.execute("select session_name,transcript_path from context_usage where session_name is not null and transcript_path is not null"):
  if r[0] in seats and os.path.exists(r[1]):seats[r[0]]=max(seats[r[0]],os.path.getmtime(r[1]))
 c.close()
 busy=set()
 factory=set(seats)
 for a in active:
  if a["destination_session"] in factory:busy.add(a["destination_session"])
 ts=time.time()
 for s,v in seats.items():
  if v and ts-v<120:busy.add(s)
 return {"active":active,"usage":usage,"seats":{s:round(ts-v) if v else None for s,v in seats.items()},"busy":sorted(busy)}

def atomic(p,data,meta):
 directory=os.path.dirname(p)
 fd,tmp=tempfile.mkstemp(prefix=".round3-",dir=directory)
 try:
  with os.fdopen(fd,"wb") as f:
   f.write(data);f.flush();os.fsync(f.fileno())
  os.chmod(tmp,meta["mode"])
  if os.geteuid()==0:os.chown(tmp,meta["uid"],meta["gid"])
  else:
   st=os.stat(tmp)
   if st.st_gid!=meta["gid"]:os.chown(tmp,-1,meta["gid"])
  os.replace(tmp,p)
 finally:
  if os.path.exists(tmp):os.unlink(tmp)

ROLLBACK=r'''#!/usr/bin/env python3
import os,sys,json,hashlib,sqlite3,tempfile,argparse
ap=argparse.ArgumentParser(description="Roll back Enclava factory round 3")
ap.add_argument("--dry-run",action="store_true")
ap.add_argument("--force",action="store_true",help="Restore even if a file changed after round 3")
ap.add_argument("--test-root",help="Restore into an isolated mirror for testing")
a=ap.parse_args()
B=os.path.dirname(os.path.abspath(__file__))
m=json.load(open(os.path.join(B,"manifest.json")))
def h(b):return hashlib.sha256(b).hexdigest()
def read(p):
 with open(p,"rb") as f:return f.read()
root=os.path.abspath(a.test_root) if a.test_root else ""
def target(p):return root+p if root else p
db=target(m["database"])
def atomic(p,data,e):
 fd,tmp=tempfile.mkstemp(prefix=".round3-rollback-",dir=os.path.dirname(p))
 try:
  with os.fdopen(fd,"wb") as f:
   f.write(data);f.flush();os.fsync(f.fileno())
  os.chmod(tmp,e["mode"])
  st=os.stat(tmp)
  if (st.st_uid,st.st_gid)!=(e["uid"],e["gid"]):
   os.chown(tmp,e["uid"] if os.geteuid()==0 else -1,e["gid"])
  os.replace(tmp,p)
 finally:
  if os.path.exists(tmp):os.unlink(tmp)
plan=[]
for e in m["files"]:
 src=B+"/files"+e["path"]
 data=read(src)
 if h(data)!=e["before_sha256"]:sys.exit("ERROR: backup checksum mismatch: "+e["path"])
 dst=target(e["path"])
 if not os.path.isfile(dst) or os.path.islink(dst):sys.exit("ERROR: missing or unsafe target: "+dst)
 cur=h(read(dst))
 if cur not in (e["before_sha256"],e["after_sha256"]) and not a.force:
  sys.exit("ERROR: later changes detected; nothing restored: "+dst+" (inspect, then use --force if appropriate)")
 plan.append((e,dst,data))
c=sqlite3.connect(db,timeout=15)
c.row_factory=sqlite3.Row
try:
 c.execute("BEGIN IMMEDIATE")
 for r in m["managed_records"]:
  row=c.execute("select body_sha256,written_at from managed_block_writes where path_key=? and block_id=?",(r["path_key"],r["block_id"])).fetchone()
  if row is None:sys.exit("ERROR: missing managed record: "+r["path_key"])
  if row["body_sha256"] not in (r["before_hash"],r["after_hash"]) and not a.force:
   sys.exit("ERROR: managed record changed later; nothing restored: "+r["path_key"])
 if a.dry_run:
  c.rollback()
  print("Dry run OK: %d files and %d managed-block records; no changes."%(len(plan),len(m["managed_records"])))
  sys.exit(0)
 for e,dst,data in plan:
  if h(read(dst))!=e["before_sha256"]:
   atomic(dst,data,e)
  print("Restored:",e["path"])
 for r in m["managed_records"]:
  c.execute("update managed_block_writes set body_sha256=?,written_at=? where path_key=? and block_id=?",(r["before_hash"],r["before_written_at"],r["path_key"],r["block_id"]))
 c.commit()
finally:
 c.close()
for e,dst,data in plan:
 st=os.stat(dst)
 assert h(read(dst))==e["before_sha256"]
 assert (st.st_mode&0o7777)==e["mode"]
print("Round 3 rollback complete and verified: %d files."%len(plan))
'''

def backup():
 assert len(PI)==7,PI
 if os.path.exists(B):sys.exit("Backup already exists; refusing to overwrite")
 data={}
 for p in TARGETS:
  assert os.path.isfile(p) and not os.path.islink(p),p
  assert os.access(p,os.W_OK) and os.access(os.path.dirname(p),os.W_OK),p
  before=rb(p);after=transform(p,before.decode()).encode()
  assert before!=after
  data[p]=(before,after)
 os.umask(0o077)
 os.mkdir(B,0o700)
 files=[]
 for p,(before,after) in data.items():
  st=os.stat(p)
  os.makedirs(os.path.dirname(B+"/files"+p),exist_ok=True)
  shutil.copy2(p,B+"/files"+p)
  assert rb(B+"/files"+p)==before
  wb(B+"/staged"+p,after)
  files.append(dict(path=p,mode=stat.S_IMODE(st.st_mode),uid=st.st_uid,gid=st.st_gid,mtime_ns=st.st_mtime_ns,
   before_sha256=sha(before),after_sha256=sha(after),before_bytes=len(before),after_bytes=len(after)))
 c=ro();records=[]
 for p,(before,after) in data.items():
  if bhash(before.decode())!=bhash(after.decode()):
   r=c.execute("select * from managed_block_writes where path_key=? and block_id='CULTURE.md'",(os.path.realpath(p),)).fetchone()
   assert r is not None,p
   assert r["body_sha256"]==bhash(before.decode()),("managed block previously edited",p)
   records.append(dict(path_key=r["path_key"],block_id=r["block_id"],before_hash=r["body_sha256"],
    before_written_at=r["written_at"],after_hash=bhash(after.decode())))
 c.close()
 m=dict(created_at=now().isoformat(),database=DB,database_snapshot=None,
  note="No full database snapshot: only small instruction files and selected managed-block hash records change.",files=files,managed_records=records)
 js(B+"/manifest.json",m)
 wt(B+"/sha256-before.txt","".join(e["before_sha256"]+"  "+e["path"]+"\n" for e in files))
 wt(B+"/rollback.sh","#!/bin/sh\nexec python3 -B \"$(dirname \"$0\")/rollback_impl.py\" \"$@\"\n",0o700)
 # dirname of the script path needs to handle invocation; use a Python shebang directly.
 wt(B+"/rollback.sh",ROLLBACK,0o700)
 diff=make_diff(m,staged=True)
 wt(B+"/CHANGELOG.md","# Factory Process Improvements (Round 3) — 2026-12-30\n\n"+
 "- Backup: "+B+"\n- Rollback: "+B+"/rollback.sh\n- Status: prepared, not yet applied.\n\n"+
 "1. Limit separate identity and queue checks to start, restore, compaction, or waking from long idle; combine them for ordinary pickups. Harmless local ordering lapses are noted and work continues.\n"+
 "2. Replace the 894-byte preamble with a "+str(len(SHORT.encode()))+"-byte version in canonical CULTURE.md files and their OpenRig projections; remove prepended copies from Pi seats and retain only the short version in lead CLAUDE.md files.\n"+
 "3. Align supporting guidance and coordinator skills. Preserve per-item checksum evidence; update OpenRig managed-block records for refreshed projections.\n\n## Unified diffs\n\n"+diff)
 for root,dirs,fs in os.walk(B):
  os.chmod(root,0o700)
  if root==B or root.startswith(B+"/files") or root.startswith(B+"/staged"):
   for f in fs:
    if root.startswith(B+"/files") or root.startswith(B+"/staged"):os.chmod(os.path.join(root,f),0o600)
 print("Backup created",B,"files",len(files),"managed records",len(records),"short bytes",len(SHORT.encode()))

def make_diff(m,staged=False):
 out=""
 for e in m["files"]:
  p=e["path"]
  after=(B+"/staged"+p) if staged else p
  d="".join(difflib.unified_diff(rd(B+"/files"+p).splitlines(True),rd(after).splitlines(True),fromfile="before"+p,tofile="after"+p))
  out+="### "+p+"\n\n````diff\n"+d+"````\n\n"
 return out

def test_rollback():
 m=json.load(open(B+"/manifest.json"))
 with tempfile.TemporaryDirectory(prefix="round3-rollback-test-") as root:
  for e in m["files"]:
   p=root+e["path"];os.makedirs(os.path.dirname(p),exist_ok=True)
   shutil.copyfile(B+"/staged"+e["path"],p);os.chmod(p,e["mode"])
  db=root+DB;os.makedirs(os.path.dirname(db),exist_ok=True)
  c=sqlite3.connect(db)
  c.execute("create table managed_block_writes(path_key text,block_id text,body_sha256 text,written_at text,primary key(path_key,block_id))")
  for r in m["managed_records"]:
   c.execute("insert into managed_block_writes values(?,?,?,?)",(r["path_key"],r["block_id"],r["after_hash"],"test"))
  c.commit();c.close()
  cmd=[B+"/rollback.sh","--test-root",root]
  dry=subprocess.run(cmd+["--dry-run"],text=True,capture_output=True)
  assert dry.returncode==0,dry.stdout+dry.stderr
  assert all(sha(rb(root+e["path"]))==e["after_sha256"] for e in m["files"])
  e=m["files"][0];p=root+e["path"]
  with open(p,"ab") as f:f.write(b"later change")
  guard=subprocess.run(cmd,text=True,capture_output=True)
  assert guard.returncode!=0
  shutil.copyfile(B+"/staged"+e["path"],p);os.chmod(p,e["mode"])
  actual=subprocess.run(cmd,text=True,capture_output=True)
  assert actual.returncode==0,actual.stdout+actual.stderr
  for e in m["files"]:
   q=root+e["path"]
   assert rb(q)==rb(B+"/files"+e["path"])
   assert stat.S_IMODE(os.stat(q).st_mode)==e["mode"]
  c=sqlite3.connect(db)
  for r in m["managed_records"]:
   assert c.execute("select body_sha256 from managed_block_writes where path_key=? and block_id=?",(r["path_key"],r["block_id"])).fetchone()[0]==r["before_hash"]
  c.close()
 live=subprocess.run([B+"/rollback.sh","--dry-run"],text=True,capture_output=True)
 assert live.returncode==0,live.stdout+live.stderr
 msg=now().isoformat()+" rollback test passed: isolated full restore of %d files and %d managed records, dry run, and later-change guard."%(len(m["files"]),len(m["managed_records"]))
 wt(B+"/rollback-test.txt",msg+"\n"+dry.stdout+live.stdout)
 print(msg)

def eligible(p,a):
 busy=set(a["busy"])
 if p in PI:return os.path.basename(os.path.dirname(os.path.dirname(p))) not in busy
 if p==LEADS[0]:return "orchestration-lead@rigb" not in busy
 if p==LEADS[1]:return "orchestration-lead@rig-a" not in busy
 # Shared guidance: wait until every factory seat that may use it is idle.
 if p.startswith(D+"/rigs/rigb/") or p in (COORDINATOR,CUST):
  return not any(s.endswith("@rigb") for s in busy)
 if p.startswith(D+"/rigs/rig-a/"):
  return not any(s.endswith("@rig-a") for s in busy)
 return not busy

def apply(mode):
 m=json.load(open(B+"/manifest.json"))
 assert os.path.exists(B+"/rollback-test.txt")
 statepath=B+"/applied.json"
 state=json.load(open(statepath)) if os.path.exists(statepath) else {"first":None,"last":None,"files":{}}
 a=activity()
 print(json.dumps(a,indent=2))
 pending=[e for e in m["files"] if e["path"] not in state["files"]]
 if mode=="all":
  chosen=pending if not a["busy"] else []
 elif mode=="idle":
  chosen=[e for e in pending if eligible(e["path"],a)]
 else:raise Exception(mode)
 for e in m["files"]:
  expected=e["after_sha256"] if e["path"] in state["files"] else e["before_sha256"]
  assert sha(rb(e["path"]))==expected,("concurrent change",e["path"])
  assert sha(rb(B+"/staged"+e["path"]))==e["after_sha256"]
 if not chosen:
  print("No files applied in this pass.");return
 c=sqlite3.connect(DB,timeout=15);c.row_factory=sqlite3.Row
 try:
  c.execute("BEGIN IMMEDIATE")
  recs={r["path_key"]:r for r in m["managed_records"]}
  for e in chosen:
   p=e["path"]
   if p in recs:
    row=c.execute("select body_sha256 from managed_block_writes where path_key=? and block_id='CULTURE.md'",(p,)).fetchone()
    assert row and row[0]==recs[p]["before_hash"],("managed record changed",p)
  for e in chosen:
   p=e["path"]
   assert sha(rb(p))==e["before_sha256"],("concurrent change",p)
   t=now().isoformat()
   atomic(p,rb(B+"/staged"+p),e)
   if p in recs:
    c.execute("update managed_block_writes set body_sha256=?,written_at=? where path_key=? and block_id='CULTURE.md'",
     (recs[p]["after_hash"],datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z"),p))
   state["files"][p]=t
   state["first"]=state["first"] or t
   state["last"]=now().isoformat()
   js(statepath,state)
  c.commit()
 finally:c.close()
 state["last"]=now().isoformat();js(statepath,state)
 log=rd(B+"/CHANGELOG.md")
 head,tail=log.split("## Unified diffs\n",1)
 head=re.sub(r"- Status:.*","- Status: applied %d/%d files; first write %s; last write %s."%(len(state["files"]),len(m["files"]),state["first"],state["last"]),head)
 head=re.sub(r"\n## Apply times\n[\s\S]*","\n",head)
 head=head.rstrip()+"\n\n## Apply times\n\n"+"".join("- "+t+" "+p+"\n" for p,t in state["files"].items())+"\n"
 wt(B+"/CHANGELOG.md",head+"## Unified diffs\n\n"+make_diff(m,staged=True))
 print("Applied",len(chosen),"files. First",state["first"],"last",state["last"])
 print("Remaining",[e["path"] for e in m["files"] if e["path"] not in state["files"]])

def verify():
 m=json.load(open(B+"/manifest.json"));ok=True
 c=ro()
 for e in m["files"]:
  p=e["path"];data=rb(p);st=os.stat(p);t=data.decode("utf-8")
  good=sha(data)==e["after_sha256"] and stat.S_IMODE(st.st_mode)==e["mode"] and st.st_uid==e["uid"] and st.st_gid==e["gid"]
  good=good and b"\x00" not in data and b"\r" not in data and t.endswith("\n") and "## Identity-first rule" not in t
  copies=t.count("**Identity:**")
  if p in CULT+LEADS+PI:good=good and copies==1 and t.count(SHORT)==1
  standing=""
  original=rd(B+"/files"+p)
  if body(t) is not None:
   rig="rigb" if "rigb" in p else "rig-a"
   src=rd(D+f"/rigs/{rig}/CULTURE.md")
   r=c.execute("select body_sha256 from managed_block_writes where path_key=? and block_id='CULTURE.md'",(p,)).fetchone()
   if bhash(t)==sha(re.sub(r"^\n+|\n+$","",src.replace("\r\n","\n")).encode()):standing="current"
   elif r and r[0]==bhash(t):standing="stale-refreshable"
   else:standing="edited";good=False
  dup=False
  if p in CULT+LEADS+PI:
   dup=original.count("## Identity-first rule")
  print(("OK " if good else "FAIL "),p,"bytes",e["before_bytes"],"->",len(data),"old copies",dup,"new copies",copies,standing)
  ok=ok and good
 c.close()
 print("short preamble bytes",len(SHORT.encode()),"all ok",ok)
 print(subprocess.getoutput("ps -o pid,lstart,comm -p 1001,1002"))
 return ok

if __name__=="__main__":
 action=sys.argv[1]
 if action=="preview":
  for p in TARGETS:
   t=rd(p);transform(p,t)
  print("preview ok",len(TARGETS),"short bytes",len(SHORT.encode()))
  print(json.dumps(activity(),indent=2))
 elif action=="backup":backup();test_rollback()
 elif action=="test-rollback":test_rollback()
 elif action in ("all","idle"):apply(action)
 elif action=="verify":sys.exit(0 if verify() else 1)
 elif action=="status":print(json.dumps(activity(),indent=2))
