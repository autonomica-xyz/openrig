date
for s in development-builder@rigb quality-qa@rigb review-reviewer@rigb development-builder@rig-a infrastructure-builder@rig-a quality-qa@rig-a review-reviewer@rig-a; do echo "## $s"; tmux capture-pane -p -t $s:0.0 | grep -v "^\s*$" | tail -6 | cut -c1-180; done
cd /home/factory-user/.openrig/state/pi
for s in development-builder@rigb quality-qa@rigb review-reviewer@rigb; do f=$(ls -t $s/sessions/*.jsonl | head -1); echo "== $s $(basename $f)"; python3 - "$f" <<'EOF'
import json,sys
for l in open(sys.argv[1]):
    try: e=json.loads(l)
    except: continue
    m=e.get("message") or {}
    if e.get("type")=="message" and m.get("role")=="assistant":
        print("   ", e["timestamp"][11:19]+"Z", m.get("provider"), m.get("model"), m.get("stopReason"), (m.get("errorMessage") or "")[:90])
    elif e.get("type")=="custom" and e.get("customType")=="pi.virtual-model-state":
        st=(e.get("data") or {}).get("state") or {}
        print("    state", e["timestamp"][11:19]+"Z", st.get("modelKey") or st.get("provider"), st.get("until"))
EOF
done
