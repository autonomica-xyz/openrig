import json,sys
d=json.load(open(sys.argv[1]))
def walk(o,path=""):
    if isinstance(o,dict):
        for k,v in o.items():
            if any(s in k.lower() for s in ["key","token","secret","auth","password","header"]):
                print(path+"/"+k, "<redacted present len=%d>"%len(str(v)))
            else: walk(v,path+"/"+k)
    elif isinstance(o,list):
        for i,v in enumerate(o): walk(v,path+"[%d]"%i)
    else:
        print(path,"=",o)
walk(d)
