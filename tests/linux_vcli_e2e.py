#!/usr/bin/env python3
import json, subprocess, sys, tempfile
from pathlib import Path
root=Path(__file__).parents[1]; scripts=root/'plugins/virtuoso-floorplan/scripts'; sys.path.insert(0,str(scripts))
from vcli_integration import router_preflight, verify_plan_evidence
plan={"schema":"layout-plan-v1","instances":[{"name":"u0","bbox":{"x":0,"y":0,"width":2,"height":3},"orientation":"R0"}],"nets":[]}
bin=str(root/'target/release/floorplan-core')
e=router_preflight(plan,binary=bin)
assert e['status']=='ok' and e['read_only']
v=verify_plan_evidence(plan,e)
assert v['verified'], v
with tempfile.TemporaryDirectory() as d:
    plan_path=Path(d)/'plan.json'; evidence_path=Path(d)/'evidence.json'; plan_path.write_text(json.dumps(plan))
    p=subprocess.run([sys.executable,str(scripts/'plan_check.py'),str(plan_path),'--binary',bin,'--evidence-out',str(evidence_path)],capture_output=True,text=True,check=True)
    assert json.loads(p.stdout)['status']=='ok' and evidence_path.exists()
print('linux vcli e2e: router preflight -> executor boundary -> verify: passed')
