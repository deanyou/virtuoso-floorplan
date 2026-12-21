import json,subprocess
from pathlib import Path
ROOT=Path(__file__).parents[1]
def run(x): return json.loads(subprocess.run([str(ROOT/'target/release/floorplan-core')],input=json.dumps({'schema':'routing-input-v1',**x}),text=True,capture_output=True,check=True).stdout)
def test_extended_rules():
 x={'metals':[{'layer':'M1','net':'A','bbox':{'x':0,'y':0,'width':1,'height':1},'width':.2,'hierarchy':'top/u0'},{'layer':'M1','net':'B','bbox':{'x':1.05,'y':0,'width':1,'height':1},'width':.2,'hierarchy':'top/u1'}], 'vias':[{'layer':'VIA12','net':'A','bbox':{'x':.4,'y':.4,'width':.2,'height':.2}}], 'expected_nets':['N'], 'edges':[], 'rules':{'min_spacing':{'M1':.2},'via_enclosure':{'VIA12':.1}}}
 kinds={f['kind'] for f in run(x)['findings']}; assert {'spacing','via_enclosure','open_net'}<=kinds
