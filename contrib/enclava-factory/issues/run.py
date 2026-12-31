import json, subprocess, sys, re, os
os.chdir("/tmp/openrig-issues")
R="autonomica-xyz/openrig"
def run(args, data=None):
 p=subprocess.run(args,input=data,text=True,capture_output=True)
 if p.returncode:
  raise SystemExit("FAILED: "+" ".join(args)+"\n"+p.stderr)
 return p.stdout.strip()
state=json.load(open("state.json")) if os.path.exists("state.json") else {"issues":{},"comments":[]}
def save():
 json.dump(state,open("state.json","w"),indent=2)
issues=json.load(open("new.json"))
def render(s):
 for k,v in state["issues"].items():
  s=s.replace("{{"+k+"}}","#"+str(v["number"]))
 return s
def api(method,path,payload):
 return json.loads(run(["gh","api","-X",method,path,"--input","-"],json.dumps(payload)))
def body(i):
 return f"""Tracking: {state['tracking_url'] and '#'+str(state['tracking'])}

## Problem
{i['problem']}

## Evidence
{i['evidence']}

## Proposed change
{i['change']}

## Acceptance criteria
{i['accept']}
"""
def initial():
 s=open("tracking.md").read()
 for i in issues: s=s.replace("{{"+i["key"]+"}}",i["title"])
 return s
mode=sys.argv[1]
if mode=="check":
 alltext=open("tracking.md").read()+open("new.json").read()+open("comments.json").read()
 bad=re.findall(r'/home/|/opt/|10\.\d+\.\d+\.\d+|127\.0\.0\.1|internal\.example|grafana|slack\.com|ssh |private-notes',alltext,re.I)
 print("bad",bad)
 for i in issues: print(i["key"],i["title"])
elif mode=="create":
 existing=json.loads(run(["gh","issue","list","-R",R,"--state","all","--limit","200","--json","number,title"]))
 titles={e["title"]:e["number"] for e in existing}
 tt="Task-level model & thinking routing: full plan"
 if "tracking" not in state:
  if tt in titles: raise SystemExit("tracking already exists")
  t=api("POST",f"repos/{R}/issues",{"title":tt,"body":initial()})
  state["tracking"]=t["number"];state["tracking_url"]=t["html_url"];save()
  print("tracking",t["html_url"],flush=True)
 for i in issues:
  if i["key"] in state["issues"]:continue
  if i["title"] in titles:raise SystemExit("already exists: "+i["title"])
  t=api("POST",f"repos/{R}/issues",{"title":i["title"],"body":body(i),"labels":["enhancement"]})
  state["issues"][i["key"]]={"number":t["number"],"url":t["html_url"],"title":i["title"]};save()
  print(i["key"],t["html_url"],flush=True)
 final=render(open("tracking.md").read())
 assert "{{" not in final
 # Name each checklist entry
 for k,v in state["issues"].items():
  final=final.replace("- [ ] #"+str(v["number"])+"\n","- [ ] #"+str(v["number"])+" — "+v["title"]+"\n")
 api("PATCH",f"repos/{R}/issues/{state['tracking']}",{"body":final})
 print("tracking updated")
elif mode=="comments":
 comments=json.load(open("comments.json"))
 for n,c in comments.items():
  if n in state["comments"]:continue
  c=render(c).replace("TRACKING","#"+str(state["tracking"]))
  assert "{{" not in c
  t=api("POST",f"repos/{R}/issues/{n}/comments",{"body":c})
  state["comments"].append(n);save()
  print(n,t["html_url"],flush=True)
