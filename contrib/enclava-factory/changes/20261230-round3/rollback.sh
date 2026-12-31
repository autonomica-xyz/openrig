#!/usr/bin/env python3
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
 if not root:
  with open(os.path.join(B,"stop-waiter"),"w") as stop:
   stop.write("Rollback requested; overnight waiter disabled.\n")
  import fcntl
  waiter_lock=open(os.path.join(B,"overnight-waiter.lock"),"a")
  for _ in range(120):
   try:
    fcntl.flock(waiter_lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    break
   except BlockingIOError:
    import time
    time.sleep(.25)
  else:
   sys.exit("ERROR: overnight waiter did not stop; nothing restored.")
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
