
import importlib.util,time,json,os,datetime
B="/home/factory-user/factory-backups/20261230-round3"
s=importlib.util.spec_from_file_location("dep",B+"/deploy.py");d=importlib.util.module_from_spec(s);s.loader.exec_module(d)
end=datetime.datetime(2026,12,30,22,15,tzinfo=d.TZ)
original=d.activity
def activity():
 a=original()
 busy=set(x["destination_session"] for x in a["active"] if x["destination_session"] in a["seats"])
 for seat,age in a["seats"].items():
  if age is not None and age<15:busy.add(seat)
 a["busy"]=sorted(busy)
 return a
d.activity=activity
rigb=set([d.D+"/rigs/rigb/CULTURE.md",d.D+"/rigs/rigb/README.md",d.LEADS[0],d.COORDINATOR,d.CUST]+[p for p in d.PI if "@rigb/" in p])
def eligible(p,a):
 busy=set(a["busy"])
 if p in rigb:return not any(x.endswith("@rigb") for x in busy)
 return not busy
d.eligible=eligible
while d.now()<end:
 if os.path.exists(B+"/stop-waiter"):break
 m=json.load(open(B+"/manifest.json"));st=json.load(open(B+"/applied.json"))
 pending=[e["path"] for e in m["files"] if e["path"] not in st["files"]]
 if not pending:break
 a=d.activity()
 if any(eligible(p,a) for p in pending):d.apply("idle")
 time.sleep(2)
print("waiter ended",d.now().isoformat(),flush=True)
