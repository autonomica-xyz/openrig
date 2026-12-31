python3 - <<'EOF'
import json,urllib.request
d=json.load(open("/home/factory-user/.openrig/state/pi/development-builder@rigb/agent/models.json"))
z=d["providers"]["zai"]
req=urllib.request.Request(z["baseUrl"].rstrip("/")+"/models", headers={"Authorization":"Bearer "+z["apiKey"]})
try:
    r=urllib.request.urlopen(req,timeout=20)
    j=json.load(r)
    print("zai /models status", r.status, [m.get("id") for m in j.get("data",[])])
except Exception as e:
    print("zai /models error", type(e).__name__, getattr(e,"code",""))
EOF
echo === omp models db glm-4 / opus / fable
python3 - <<'EOF'
import sqlite3
c=sqlite3.connect("file:/home/factory-user/.omp/agent/models.db?mode=ro", uri=True)
tabs=[r[0] for r in c.execute("select name from sqlite_master where type='table'")]
print(tabs)
for t in tabs:
    cols=[r[1] for r in c.execute(f"pragma table_info('{t}')")]
    print(t, cols)
EOF
