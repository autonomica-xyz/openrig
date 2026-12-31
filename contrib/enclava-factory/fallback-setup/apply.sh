set -euo pipefail
P=/home/factory-user/.openrig/state/pi
A="$P/development-builder@rigb/agent"
# restore settings.json renamed by the accidental omp migration at 08:49:39
if [ ! -e "$A/settings.json" ] && [ -e "$A/settings.json.bak" ]; then cp -p "$A/settings.json.bak" "$A/settings.json"; echo restored settings.json; fi
python3 - <<'PY'
import json, os, shutil
P="/home/factory-user/.openrig/state/pi"
tok=open("/home/factory-user/.omp/auth-gateway.token").read().strip()
seats=["development-builder@rigb","quality-qa@rigb","review-reviewer@rigb","development-builder@rig-a","infrastructure-builder@rig-a","quality-qa@rig-a","review-reviewer@rig-a"]
def m(i,n,cw,mo,think=None):
    d={"id":i,"name":n,"reasoning":True,"input":["text"],"contextWindow":cw,"maxTokens":mo}
    if think: d["thinkingLevelMap"]=think
    return d
for s in seats:
    a=f"{P}/{s}/agent"
    mp=f"{a}/models.json"
    d=json.load(open(mp))
    d["providers"]["omp"]={"name":"OMP gateway (local loopback)","baseUrl":"http://127.0.0.1:18081/v1","apiKey":tok,"api":"openai-completions","authHeader":True,
      "models":[
        m("anthropic/claude-sonnet-5-6","Claude Sonnet 5.6 via omp",200000,64000),
        m("devin/swe-2","Devin SWE-2 via omp",262000,128000),
        m("devin/swe-2-1","Devin SWE-2.1 via omp",262000,66000),
        m("devin/swe-2-flash","Devin SWE-2 Flash via omp",262000,131000),
      ]}
    st=os.stat(mp)
    tmp=mp+".factory-tmp"
    with open(tmp,"w") as f: json.dump(d,f,indent=2); f.write("\n")
    os.chmod(tmp, st.st_mode & 0o7777)
    os.replace(tmp, mp)
    sp=f"{a}/settings.json"
    sd=json.load(open(sp))
    for x in ["xai/grok-4.7","omp/devin/swe-2","omp/devin/swe-2-1","omp/anthropic/claude-sonnet-5-6"]:
        if x not in sd["enabledModels"]: sd["enabledModels"].append(x)
    st=os.stat(sp)
    tmp=sp+".factory-tmp"
    with open(tmp,"w") as f: json.dump(sd,f,indent=2); f.write("\n")
    os.chmod(tmp, st.st_mode & 0o7777)
    os.replace(tmp, sp)
    rp=f"{a}/extensions/fallback-router.ts"
    st=os.stat(rp)
    shutil.copyfile("/tmp/factory-modeltest/fallback-router.ts", rp+".factory-tmp")
    os.chmod(rp+".factory-tmp", st.st_mode & 0o7777)
    os.replace(rp+".factory-tmp", rp)
    print("updated", s)
PY
md5sum $P/*/agent/extensions/fallback-router.ts
ls -la "$A" | grep -E "settings|config"
