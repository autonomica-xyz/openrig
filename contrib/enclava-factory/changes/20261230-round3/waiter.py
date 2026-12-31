
import importlib.util,time,json,os,datetime,sys
p="/home/factory-user/factory-backups/20261230-round3/deploy.py"
s=importlib.util.spec_from_file_location("dep",p);d=importlib.util.module_from_spec(s);s.loader.exec_module(d)
deadline=d.parse if hasattr(d,"parse") else None
end=datetime.datetime(2026,12,30,21,33,tzinfo=d.TZ)
while d.now()<end:
 if os.path.exists(d.B+"/stop-waiter"):
  print("stopped by operator",flush=True);sys.exit(0)
 a=d.activity()
 if not a["busy"]:
  d.apply("all")
  break
 time.sleep(5)
else:
 print("deadline reached; no automatic application",flush=True)
