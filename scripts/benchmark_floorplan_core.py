import json, subprocess, time
plan = {"schema":"layout-plan-v1", "instances":[{"name":f"i{i}","bbox":{"x":float(i),"y":0.0,"width":1.0,"height":1.0},"orientation":"R0"} for i in range(1000)], "nets":[]}
start=time.perf_counter()
for _ in range(100):
    subprocess.run(["target/release/floorplan-core"], input=json.dumps(plan), text=True, capture_output=True, check=True)
elapsed=time.perf_counter()-start
print(json.dumps({"iterations":100,"instances":1000,"elapsed_seconds":elapsed,"runs_per_second":100/elapsed}))
