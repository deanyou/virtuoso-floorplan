import json, subprocess, time
from pathlib import Path
OUT=Path('benchmarks/fixtures'); OUT.mkdir(parents=True,exist_ok=True)
def make(kind,n=1200):
 a=[]
 for i in range(n):
  if kind=='sparse': x=i*20.; y=0.; w=h=1.
  elif kind=='uniform': x=(i%40)*2.; y=(i//40)*2.; w=h=1.5
  elif kind=='dense': x=(i%40)*.12; y=(i//40)*.12; w=h=1.
  else: x=(i%40)*2.; y=(i//40)*2.; w=h=80.
  a.append({'name':f'{kind}:{i}','bbox':{'x':x,'y':y,'width':w,'height':h},'orientation':'R0'})
 return {'schema':'layout-plan-v1','source':f'adaptive-{kind}','instances':a,'nets':[]}
def rect(o): b=o['bbox'];return b['x'],b['y'],b['x']+b['width'],b['y']+b['height']
def naive(a):
 p=0;area=0
 for i in range(len(a)):
  x,y,X,Y=rect(a[i])
  for j in range(i+1,len(a)):
   u,v,U,V=rect(a[j]);z=max(0,min(X,U)-max(x,u))*max(0,min(Y,V)-max(y,v));p+=z>1e-12;area+=z
 return p,area
def run(kind):
 plan=make(kind); path=OUT/f'adaptive-{kind}.json';path.write_text(json.dumps(plan,separators=(',',':')))
 t=time.perf_counter(); ref=naive(plan['instances']); nt=time.perf_counter()-t
 t=time.perf_counter(); out=json.loads(subprocess.run(['target/release/floorplan-core'],input=json.dumps(plan),text=True,capture_output=True,check=True).stdout); rt=time.perf_counter()-t
 m=out['metrics']; return {'fixture':str(path),'instances':len(plan['instances']),'naive_seconds':round(nt,6),'adaptive_seconds':round(rt,6),'speedup':round(nt/rt,2),'algorithm':m['algorithm'],'overlap_pairs':m['overlap_pairs'],'pair_match':ref[0]==m['overlap_pairs'],'area_delta':abs(ref[1]-m['overlap_area']),'estimated_candidates':m['estimated_candidates'],'actual_candidates':m['actual_candidates'],'candidate_ratio':round(m['actual_candidates']/max(1,m['estimated_candidates']),3),'calibration_action':('tighten-grid' if m['actual_candidates']>m['estimated_candidates']*2 else ('relax-grid' if m['actual_candidates']*2<m['estimated_candidates'] else 'stable')), 'recommended_density_threshold':(0.10 if m['actual_candidates']*2<m['estimated_candidates'] else (0.20 if m['actual_candidates']>m['estimated_candidates']*2 else 0.15))}
print(json.dumps([run(k) for k in ('sparse','uniform','dense','huge')],indent=2))
