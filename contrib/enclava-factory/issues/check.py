import json,glob,urllib.request,collections
t=open("/home/factory-user/.omp/auth-gateway.token").read().strip()
req=urllib.request.Request("http://127.0.0.1:18081/v1/models",headers={"Authorization":"Bearer "+t})
d=json.load(urllib.request.urlopen(req,timeout=20))
print("devin models",sum(1 for m in d["data"] if m["id"].startswith("devin/")))
for f in sorted(glob.glob("/home/factory-user/.openrig/state/pi/*/runner-state.json")):
 d=json.load(open(f)); c=d.get("compaction")
 if c:
  print(f.split("/")[-2], {k:c.get(k) for k in ("reason","startedAt","endedAt","aborted")}, str(c.get("errorMessage",""))[:500])
