set -e
T=/tmp/factory-modeltest/agent5
rm -rf $T; mkdir -p $T/sessions; chmod 700 $T
A=/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent
cp -a $A/extensions $T/; cp $A/settings.json $T/
python3 - <<'PY'
import json,os
d=json.load(open("/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent/models.json"))
for p in ("zai","xiaomi"):
    d["providers"][p]["apiKey"]="invalid-test-key"
json.dump(d,open("/tmp/factory-modeltest/agent5/models.json","w"))
a=json.load(open("/home/factory-user/.pi/agent/auth.json"))
a.pop("xai",None)
fd=os.open("/tmp/factory-modeltest/agent5/auth.json", os.O_WRONLY|os.O_CREAT|os.O_TRUNC, 0o600)
with os.fdopen(fd,"w") as f: json.dump(a,f)
PY
cd /tmp/factory-modeltest
export PI_CODING_AGENT_DIR=$T
for i in 1 2 3 4 5; do
  echo "## turn $i"
  timeout 300 pi -p --session-dir $T/sessions --continue --model enclava/fallback "Reply with exactly: OK" > fb5.txt 2>&1 || echo exit=$?
  grep -vE "^\s+at |^\s*$" fb5.txt | tail -2 | cut -c1-200
done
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
rm -f $T/auth.json
