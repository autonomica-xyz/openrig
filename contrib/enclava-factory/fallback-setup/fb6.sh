set -e
T=/tmp/factory-modeltest/agent6
rm -rf $T; mkdir -p $T/sessions; chmod 700 $T
A=/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent
cp -a $A/extensions $T/; cp $A/settings.json $T/; cp $A/models.json $T/
ln -s /home/factory-user/.pi/agent/auth.json $T/auth.json
sed -i 's#\["omp", "devin/swe-2"\],#["omp", "devin/swe-2-nonexistent-test"],#; s#\["omp", "devin/swe-2-1"\],#["omp", "devin/swe-2-1-nonexistent-test"],#' $T/extensions/fallback-router.ts
grep -n omp $T/extensions/fallback-router.ts | head
cd /tmp/factory-modeltest
export PI_CODING_AGENT_DIR=$T
for i in 1 2 3 4 5; do
  timeout 300 pi -p --session-dir $T/sessions --continue --model enclava/fallback "Reply with exactly: OK" > fb6.txt 2>&1 || echo "turn $i exit=$?"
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
