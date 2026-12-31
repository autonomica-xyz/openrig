python3 - <<'PY'
import os, json, hashlib, datetime
B="/home/factory-user/factory-backups/20261231-rigb-fallback"
def sha(p):
    with open(p,"rb") as f: return hashlib.sha256(f.read()).hexdigest()
files=[]
for dp,dn,fn in os.walk(B+"/files"):
    for f in fn:
        src=os.path.join(dp,f)
        p=src[len(B+"/files"):]
        st=os.stat(src)
        e={"path":p,"mode":st.st_mode & 0o7777,"before_sha256":sha(src),"before_bytes":st.st_size}
        if os.path.exists(p):
            e["after_sha256"]=sha(p); e["after_bytes"]=os.path.getsize(p)
        else:
            e["after_sha256"]=None; e["missing_after"]=True
        files.append(e)
created=[]
A="/home/factory-user/.openrig/state/pi/development-builder@rigb/agent"
for f in ["settings.json"]:
    pass
m={"created_at":datetime.datetime.now().astimezone().isoformat(),
   "files":sorted(files,key=lambda e:e["path"]),
   "created_files":[],
   "services":["omp-auth-gateway-factory.service","omp-auth-broker-factory.service"],
   "note":"settings.json of development-builder@rigb was renamed to settings.json.bak at 08:49:39 CET by an accidental omp invocation; it was restored from the .bak (identical content) before editing. Rollback restores original settings.json content."}
json.dump(m,open(B+"/manifest.json","w"),indent=1)
for e in m["files"]:
    print(e["path"].replace("/home/factory-user/.openrig/state/pi/",""), e["before_sha256"][:10], (e["after_sha256"] or "-")[:10], "changed" if e["before_sha256"]!=e["after_sha256"] else "same")
PY