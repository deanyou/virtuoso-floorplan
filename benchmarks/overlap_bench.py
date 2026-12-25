import json, subprocess, time
for n in (1000, 5000, 10000):
 p={"schema":"layout-plan-v1","instances":[{"name":f"i{i}","bbox":{"x":float(i%200),"y":float(i//200),"width":1.0,"height":1.0},"orientation":"R0"} for i in range(n)],"nets":[]}
 t=time.perf_counter(); out=subprocess.run(["target/release/floorplan-core"],input=json.dumps(p),text=True,capture_output=True,check=True); dt=time.perf_counter()-t
 print(json.dumps({"instances":n,"elapsed_seconds":round(dt,6),"overlap_pairs":json.loads(out.stdout)["metrics"]["overlap_pairs"]}))
