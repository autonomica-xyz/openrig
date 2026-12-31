set -e
T=/tmp/factory-modeltest/agent2
rm -rf $T; mkdir -p $T/sessions; chmod 700 $T
A=/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent
cp -a $A/extensions $T/; cp $A/settings.json $T/; cp $A/models.json $T/
ln -s /home/factory-user/.pi/agent/auth.json $T/auth.json
cd /tmp/factory-modeltest
export PI_CODING_AGENT_DIR=$T
pi --list-models enclava 2>&1 | awk '{print $1,$2}'
echo "## fallback turn"
timeout 240 pi -p --session-dir $T/sessions --mode json --model enclava/fallback "Reply with exactly: OK" > fb.jsonl 2> fb.err || echo exit=$?
python3 - <<'PY'
import json
for l in open("/tmp/factory-modeltest/fb.jsonl"):
    try: e=json.loads(l)
    except: continue
    m=e.get("message") or {}
    if e.get("type") in ("message_end","turn_end") and m.get("role")=="assistant":
        txt=" ".join(x.get("text","") for x in m.get("content",[]) if isinstance(x,dict))
        print(e.get("type"), m.get("provider"), m.get("model"), m.get("stopReason"), (m.get("errorMessage") or "")[:120], repr(txt[:60]))
PY
grep -v "^\s*$" fb.err | head -5 | cut -c1-300
echo "## session states"
for f in $T/sessions/*.jsonl; do python3 - "$f" <<'PY'
import json,sys
for l in open(sys.argv[1]):
    e=json.loads(l)
    if e.get("type")=="custom" and e.get("customType")=="pi.virtual-model-state":
        print(json.dumps(e.get("data"))[:300])
    m=e.get("message") or {}
    if e.get("type")=="message" and m.get("role")=="assistant":
        print("asst", m.get("provider"), m.get("model"), m.get("stopReason"), (m.get("errorMessage") or "")[:100])
PY
done
