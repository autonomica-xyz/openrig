
import json,os,subprocess,hashlib,importlib.util
B="/home/factory-user/factory-backups/20261230-round3"
s=importlib.util.spec_from_file_location("dep",B+"/deploy.py");d=importlib.util.module_from_spec(s);s.loader.exec_module(d)
m=json.load(open(B+"/manifest.json"));st=json.load(open(B+"/applied.json"))
print("now",d.now().isoformat())
print(subprocess.getoutput("ps -eo pid,args | grep '[o]vernight-waiter.py'"))
bad=[]
for e in m["files"]:
 p=e["path"];b=d.rb(p)
 if p in st["files"]:
  t=b.decode()
  if d.sha(b)!=e["after_sha256"] or (p in d.CULT+d.LEADS+d.PI and (t.count("**Identity:**")!=1 or "## Identity-first rule" in t)):bad.append(p)
 print(st["files"].get(p,"PENDING"),p)
print("bad",bad)
print("stop switch",os.path.exists(B+"/stop-waiter"))
print("errors",[x for x in open(B+"/overnight-waiter.log") if "ERROR" in x])
c=d.ro()
for r in c.execute("select transition_id,ts,actor_session,transition_note from queue_transitions where transition_id>10000 order by transition_id"):
 n=r["transition_note"] or ""
 if any(k in n.lower() for k in ["stop","mismatch","drift","checksum"]):print(tuple(r)[:3],n[:400])
c.close()
