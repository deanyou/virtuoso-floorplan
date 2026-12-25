#!/usr/bin/env python3
import argparse, json, sys
from floorplan_core import plan_check
p=argparse.ArgumentParser(description="Read-only VCLI-compatible floorplan plan check")
p.add_argument("plan"); p.add_argument("--expected-base-fingerprint"); p.add_argument("--binary"); p.add_argument("--timeout",type=float,default=10.0); p.add_argument("--evidence-out")
a=p.parse_args()
with open(a.plan, encoding="utf-8") as f: plan=json.load(f)
out=plan_check(plan,a.expected_base_fingerprint,binary=a.binary,timeout=a.timeout)
text=json.dumps(out,indent=2,sort_keys=True)+"\n"
if a.evidence_out:
    with open(a.evidence_out,"w",encoding="utf-8") as f:f.write(text)
print(text,end="")
sys.exit(0 if out.get("status") in ("ok","degraded") else 2)
