
p='/usr/lib/node_modules/@openrig/cli/daemon/dist/domain/managed-blocks.js'
ls=open(p).read().splitlines()
for a,b in [(1,100),(175,275)]:
 for i in range(a-1,min(b,len(ls))):print(i+1,ls[i])
