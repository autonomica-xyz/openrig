
import os,re,json,glob,difflib,hashlib
ROOT="/tmp/factory-prep/round3"
D="/opt/example-factory/library/department"
CULT=[D+f"/rigs/{r}/CULTURE.md" for r in ("rigb","rig-a")]
LEADS=[D+"/rigs/rigb/lead/CLAUDE.md",D+"/rigs/rig-a/CLAUDE.md"]
PI=sorted("/home/factory-user/.openrig/state/pi/"+s+"/agent/AGENTS.md" for s in [
"development-builder@rigb","quality-qa@rigb","review-reviewer@rigb",
"development-builder@rig-a","infrastructure-builder@rig-a","quality-qa@rig-a","review-reviewer@rig-a"])

SHORT=("**Identity:** After start, restore, compaction, or waking from long idle only: run `rig whoami --json`, then `rig queue list --owned --json`. "
"On pickup, check both in one step: `rig whoami --json && rig queue list --owned --json`. "
"If you acted before checking and nothing was published or changed externally, note it, check and continue; keep work and don't stall peers. Stop only for a publication or change under the wrong identity/ownership. "
"Use `factory_prep.py`; private artifacts 0700/0600. Display errors aren't stops. Studio gates need named choices.\n\n")

FULL=("Run `rig whoami --json` alone, then `rig queue list --owned --json`, only after a seat start, restore, compaction, or a wake from long idle. "
"On an ordinary pickup, verify identity and assignment together in one step (`rig whoami --json && rig queue list --owned --json`). "
"If you ran a command before checking identity and nothing was published, pushed, commented, or state-changed, record the lapse in your notes, do the check, and continue; do not discard work, stop, or stall a paired seat. "
"Treat an ordering lapse as fatal only if something was published or changed under the wrong identity or ownership.")

def read(p):
 return open(ROOT+p,encoding="utf-8",newline="").read()

def main():
 first=read(CULT[0])
 m=re.search(r"\n\n(?=# )",first)
 old=first[:m.start()+2]
 assert old.startswith("## Identity-first rule") and old.count("## Identity-first rule")==1
 assert "4. **Private artifacts" in old
 print("old bytes",len(old.encode()),"new bytes",len(SHORT.encode()))
 out={}
 for p in CULT:
  t=read(p);assert t.count(old)==1 and t.startswith(old)
  out[p]=t.replace(old,SHORT,1)
 for p in LEADS:
  t=read(p);assert t.count(old)==1 and t.startswith(old)
  out[p]=SHORT+t[len(old):]
 for p in PI:
  t=read(p)
  assert t.startswith(old),(p,t[:100])
  t=t[len(old):]
  marker="<!-- BEGIN OpenRig MANAGED BLOCK: CULTURE.md -->\n"
  assert t.count(marker)==1
  if "@rigb/" in p:
   assert t.count(old)==1 and marker+old in t
   t=t.replace(marker+old,marker+SHORT,1)
  else:
   assert old not in t
   t=t.replace(marker,marker+SHORT,1)
  out[p]=t
 for p in list(out):
  out[p]=out[p].replace("**Queue only.** Run `rig whoami --json` first, including after recovery.",
                        "**Queue only.** Verify identity as described in the Identity rule above.")

 p=D+"/DEPARTMENT.md";t=read(p)
 a=[l for l in t.splitlines() if l.startswith("- **Identity-first after compaction/restore/wake:**")]
 assert len(a)==1
 out[p]=t.replace(a[0],"- **Identity checks:** "+FULL)
 for r in ["builder","reviewer","qa","team-lead"]:
  p=D+f"/agents/{r}/guidance/role.md";t=read(p)
  a="After any pickup, wake, restore, split, or compaction, run `rig whoami --json` alone first, then `rig queue list --owned --json`, before reading guidance."
  assert t.count(a)==1
  out[p]=t.replace(a,FULL)
 p=D+"/rigs/rigb/README.md";t=read(p)
 a="After any pickup, wake, restore, split, or compaction, every seat runs `rig whoami --json` alone first, then `rig queue list --owned --json` before reading guidance or repo files."
 assert t.count(a)==1
 out[p]=t.replace(a,FULL)
 for p,t in out.items():
  assert t.count("## Identity-first rule")==0
  if p in CULT+LEADS+PI:assert t.count(SHORT)==1,p
  dst=ROOT+"/after"+p
  os.makedirs(os.path.dirname(dst),exist_ok=True)
  with open(dst,"w",encoding="utf-8",newline="") as f:f.write(t)

 diff=""
 for p,t in sorted(out.items()):
  diff+= "".join(difflib.unified_diff(read(p).splitlines(True),t.splitlines(True),fromfile="before"+p,tofile="after"+p,n=1))
 open(ROOT+"/preview.diff","w").write(diff)
 json.dump({p:hashlib.sha256(read(p).encode()).hexdigest() for p in out},open(ROOT+"/prepared-before.json","w"),indent=2)
 print("prepared",len(out),"files")

if __name__=="__main__":main()
