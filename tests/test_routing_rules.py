import json,subprocess
from pathlib import Path
ROOT=Path(__file__).parents[1]
def test_routing_rule_regressions():
 inp={"metals":[{"layer":"M1","net":"A","bbox":{"x":0,"y":0,"width":1,"height":1},"width":.1,"hierarchy":"top/u0"},{"layer":"M1","net":"B","bbox":{"x":.9,"y":0,"width":1,"height":1},"width":.2,"hierarchy":"top/u1"}],"expected_nets":["N"],"edges":[],"rules":{"min_width":{"M1":.2},"min_spacing":{"M1":.2}}}
 out=json.loads(subprocess.run([str(ROOT/'target/release/floorplan-core')],input=json.dumps({"schema":"routing-input-v1",**inp}),text=True,capture_output=True,check=True).stdout)
 kinds={x['kind'] for x in out['findings']}; assert {'min_width','hierarchy_short','open_net'} <= kinds
