import json, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parents[1]/"plugins/virtuoso-floorplan/scripts"))
from floorplan_core import *
PLAN={"schema":"layout-plan-v1","instances":[{"name":"a","bbox":{"x":0,"y":0,"width":2,"height":3},"orientation":"R0"}],"nets":[]}
def test_missing_binary_fallback(): assert plan_check(PLAN,binary="/missing/floorplan-core")["fallback"]
def test_invalid_json_fallback(tmp_path):
 p=tmp_path/"bad"; p.write_text("#!/bin/sh\nprintf bad"); p.chmod(0o755)
 assert plan_check(PLAN,binary=str(p))["backend"]=="python-fallback"
def test_timeout_fallback(tmp_path):
 p=tmp_path/"slow"; p.write_text("#!/bin/sh\nsleep 1"); p.chmod(0o755)
 assert plan_check(PLAN,binary=str(p),timeout=.01)["fallback"]
def test_fingerprint_mismatch(): assert plan_check(PLAN,"sha256:bad")["status"]=="rejected"
