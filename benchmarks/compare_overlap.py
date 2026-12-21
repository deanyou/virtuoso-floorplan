import json, subprocess, time
from pathlib import Path
from generate_real_overlap_fixture import plan as p
a=p['instances']
assert len(a)==4900
def rect(o): b=o['bbox']; return b['x'],b['y'],b['x']+b['width'],b['y']+b['height']
def naive():
 total=0.;pairs=0
 for i in range(len(a)):
  x1,y1,x2,y2=rect(a[i])
  for j in range(i+1,len(a)):
   X1,Y1,X2,Y2=rect(a[j]); o=max(0,min(x2,X2)-max(x1,X1))*max(0,min(y2,Y2)-max(y1,Y1))
   if o>1e-9:pairs+=1;total+=o
 return pairs,total
start=time.perf_counter(); np=naive(); naive_s=time.perf_counter()-start
start=time.perf_counter(); out=json.loads(subprocess.run(['target/release/floorplan-core'],input=json.dumps(p),text=True,capture_output=True,check=True).stdout); grid_s=time.perf_counter()-start
g=out['metrics']; print(json.dumps({'instances':len(a),'naive_seconds':round(naive_s,6),'adaptive_seconds':round(grid_s,6),'speedup':round(naive_s/grid_s,2),'naive_pairs':np[0],'adaptive_pairs':g['overlap_pairs'],'area_delta':abs(np[1]-g['overlap_area'])}))
assert np[0] == g['overlap_pairs'] == 552204 and abs(np[1]-g['overlap_area']) < 1e-6
