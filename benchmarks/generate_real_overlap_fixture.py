import json
from pathlib import Path
src=json.loads(Path('plugins/virtuoso-floorplan/examples/demo/routing-plan.json').read_text())
items=[]
for master,data in src.get('masters',{}).items():
  for k,w in enumerate(data.get('wires',[])):
    layer,net,x1,y1,x2,y2,width,*_=w; x=min(x1,x2)-width/2; y=min(y1,y2)-width/2
    items.append((f'{master}:wire:{k}',x,y,abs(x2-x1)+width,abs(y2-y1)+width))
  for k,v in enumerate(data.get('vias',[])):
    layer,net,x,y,size=v; items.append((f'{master}:via:{k}',x-size/2,y-size/2,size,size))
# Replicate the real routing primitives in overlapping windows. Source geometry is unchanged,
# only deterministic placement copies are added to create a stress fixture.
out=[]
for tile in range(100):
  dx=(tile%10)*0.12; dy=(tile//10)*0.12
  for name,x,y,w,h in items: out.append({'name':f'{name}:t{tile}','bbox':{'x':x+dx,'y':y+dy,'width':w,'height':h},'orientation':'R0'})
plan={'schema':'layout-plan-v1','source':'plugins/virtuoso-floorplan/examples/demo/routing-plan.json','instances':out,'nets':[]}
Path('benchmarks/fixtures').mkdir(parents=True,exist_ok=True)
Path('benchmarks/fixtures/demo-routing-overlap-100x.json').write_text(json.dumps(plan,separators=(',',':'))+'\n')
print(json.dumps({'source_primitives':len(items),'instances':len(out),'fixture':'benchmarks/fixtures/demo-routing-overlap-100x.json'}))
