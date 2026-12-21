import json
from pathlib import Path
DEFAULT=0.15
def update_threshold(history, current=DEFAULT):
    ratios=[float(x) for x in history if 0<=float(x)<=100]
    if not ratios:return current
    r=sum(ratios[-5:])/min(5,len(ratios)); target=current
    if r<0.25: target-=0.02
    elif r>0.75: target+=0.02
    return round(min(0.5,max(0.05,target)),2)
def update_file(path, ratio):
    p=Path(path); data=json.loads(p.read_text()) if p.exists() else {'threshold':DEFAULT,'history':[]}
    data['history']=(data.get('history',[])+[float(ratio)])[-20:]; data['threshold']=update_threshold(data['history'],data.get('threshold',DEFAULT)); p.write_text(json.dumps(data,indent=2)+'\n'); return data
