"""Compare identical worker streams with and without per-net reuse."""
import json
import statistics
import subprocess
import time
from pathlib import Path

binary = Path(__file__).resolve().parents[1]/"target/release/floorplan-core"
nets = []
for n in range(16):
    wire = dict(layer="M1", rect=[0,n,1,n+.2], width=.2, role="sig", ends=[])
    nets.append(dict(net=str(n), top=250, wires=[wire]*250, vias=[], ports=[], boxes=[]))
streams = []
for reuse in (False, True):
    frames = []
    for i in range(10):
        nets[0]["ports"] = [[i,0]]
        frames.append(json.dumps(dict(schema="workspace-routing-v1", tol=.0001,
                                      bounds=[0,0,20,20], metals=[], nets=nets, reuseNets=reuse)))
    streams.append(("\n".join(frames)+"\n").encode())
times = [[], []]
for r in range(6):
    for k in (r%2, 1-r%2):
        start = time.perf_counter()
        out = subprocess.check_output([binary,"--workspace-worker"], input=streams[k])
        if r:
            times[k].append((time.perf_counter()-start)*1000)
        rows = list(map(json.loads,out.splitlines()))
        assert [x.pop("net_hits") for x in rows] == [0]+[15*k]*9
        assert all(x["findings"]==[] and x["opens"]==x["drops"]==0 for x in rows)
print("synthetic worker ms (full, reused)", list(map(statistics.median,times)))
