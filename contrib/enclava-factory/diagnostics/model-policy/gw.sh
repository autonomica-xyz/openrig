T=$(cat ~/.omp/auth-gateway.token)
for p in /v1/models /models /health /v1/status; do echo "== $p"; curl -s -m 20 -H "Authorization: Bearer $T" http://127.0.0.1:18081$p | python3 -c '
import sys,json
s=sys.stdin.read()
try:
    d=json.loads(s)
except Exception:
    print(s[:300]); sys.exit()
items=d.get("data",d) if isinstance(d,dict) else d
if isinstance(items,list):
    for m in items: print(" ", m.get("id") if isinstance(m,dict) else m, "|", (m.get("owned_by") if isinstance(m,dict) else ""))
else:
    print(json.dumps(d)[:500])
'; done
echo ===journal
journalctl --user -u omp-auth-gateway-factory.service --no-pager -o short-iso 2>/dev/null | tail -30 | cut -c1-250
