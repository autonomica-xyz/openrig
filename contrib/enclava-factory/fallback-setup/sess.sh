cd /home/factory-user/.openrig/state/pi
for s in development-builder@rigb development-builder@rig-a; do f=$(ls -t $s/sessions/*.jsonl | head -1); echo "== $s $(basename $f)"; python3 - "$f" <<'EOF'
import json,sys
for l in open(sys.argv[1]):
    try: e=json.loads(l)
    except: continue
    if e.get("timestamp","") > "2026-12-31T06:56" and "rig-a" in sys.argv[1]: continue
    m=e.get("message") or {}
    t=e.get("type")
    if t=="message":
        c=m.get("content")
        txt=c if isinstance(c,str) else " ".join((x.get("text") or "") for x in c if isinstance(x,dict)) if isinstance(c,list) else ""
        print("  ", e["timestamp"][11:19], m.get("role"), m.get("provider") or "", m.get("stopReason") or "", (m.get("errorMessage") or "")[:60], "|", txt[:100].replace("\n"," "))
    else:
        print("  ", e.get("timestamp","")[11:19], t, e.get("customType",""), json.dumps(e.get("data"))[:160] if e.get("data") else "")
EOF
done
echo; tmux capture-pane -p -t development-builder@rigb:0.0 -S -60 | grep -v "^\s*$" | tail -30 | cut -c1-200
