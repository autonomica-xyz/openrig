python3 - <<'EOF'
import json,glob,collections,re
rows=[]
for f in sorted(glob.glob("/home/factory-user/.omp/logs/omp.2026-12-31.*.log")):
    for line in open(f,errors="replace"):
        try: e=json.loads(line)
        except: continue
        if e.get("message")=="auth-gateway request":
            rows.append((e["timestamp"][11:19], f.split(".")[-2], e.get("model"), e.get("resolvedProvider"), e.get("resolvedModel"), e.get("status"), e.get("clientId") or e.get("client")))
print("gateway requests:",len(rows))
c=collections.Counter((r[2],r[3],r[4]) for r in rows)
for k,v in c.items():
    ts=[r[0] for r in rows if (r[2],r[3],r[4])==k]
    print(" ",k,"n=",v,"first",min(ts),"last",max(ts), "pids", sorted(set(r[1] for r in rows if (r[2],r[3],r[4])==k)))
print("keys sample:", sorted(set(k for f in glob.glob("/home/factory-user/.omp/logs/omp.2026-12-31.1003.log") for l in open(f) for k in (json.loads(l).keys() if l.startswith("{") else []))))
EOF
echo ===HERMES
for f in ~/.hermes/profiles/coordinator/config.yaml ~/.hermes/config.yaml ~/.claude/settings.json; do echo "-- $f"; grep -niE "model|provider|devin|18081|base_url|omp" "$f" | sed -E "s/((key|token|secret)[a-z_]*[[:space:]]*[:=][[:space:]]*).*/\1<redacted>/I" | cut -c1-200; done
