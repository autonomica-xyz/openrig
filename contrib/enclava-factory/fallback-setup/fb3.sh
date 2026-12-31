set -e
T=/tmp/factory-modeltest/agent3
rm -rf $T; mkdir -p $T/sessions; chmod 700 $T
A=/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent
cp -a $A/extensions $T/; cp $A/settings.json $T/
python3 - <<'PY'
import json
d=json.load(open("/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent/models.json"))
for p in ("zai","xiaomi"):
    d["providers"][p]["apiKey"]="invalid-test-key"
json.dump(d,open("/tmp/factory-modeltest/agent3/models.json","w"))
PY
cd /tmp/factory-modeltest
export PI_CODING_AGENT_DIR=$T
echo "## fallback without codex/zai/xiaomi auth"
timeout 300 pi -p --session-dir $T/sessions --model enclava/fallback "Reply with exactly: OK" > fb3.txt 2>&1 || echo exit=$?
grep -vE "^\s+at |^\s*$" fb3.txt | tail -3 | cut -c1-200
for f in $T/sessions/*.jsonl; do python3 - "$f" <<'PY'
import json,sys
for l in open(sys.argv[1]):
    e=json.loads(l)
    m=e.get("message") or {}
    if e.get("type")=="message" and m.get("role")=="assistant":
        print("  asst", e["timestamp"][11:19]+"Z", m.get("provider"), m.get("model"), m.get("stopReason"), (m.get("errorMessage") or "")[:100])
    if e.get("type")=="custom" and e.get("customType")=="pi.virtual-model-state":
        st=(e.get("data") or {}).get("state") or {}
        print("  state", st.get("modelKey"), st.get("until"))
PY
done
