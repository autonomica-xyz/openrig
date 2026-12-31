import json
d=json.load(open("/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent/models.json"))
tok=open("/home/factory-user/.omp/auth-gateway.token").read().strip()
def m(i,n,cw,mo): return {"id":i,"name":n,"reasoning":True,"input":["text"],"contextWindow":cw,"maxTokens":mo}
d["providers"]["omp"]={"name":"OMP gateway (local)","baseUrl":"http://127.0.0.1:18081/v1","apiKey":tok,"api":"openai-completions","authHeader":True,
 "models":[m("anthropic/claude-sonnet-5-6","Claude Sonnet 5.6 via omp",200000,64000),
           m("devin/swe-2","Devin SWE-2 via omp",262000,128000),
           m("devin/swe-2-flash","Devin SWE-2 Flash via omp",262000,128000),
           m("devin/swe-2-1","Devin SWE-2.1 via omp",262000,66000),
           m("xai-oauth/grok-4.7","Grok 4.7 via omp",500000,64000)]}
json.dump(d,open("/tmp/factory-modeltest/agent/models.json","w"),indent=2)
