"""Compare identical worker streams: full, cached full, cached delta."""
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
for mode in range(3):
    frames = []
    for i in range(10):
        nets[0]["ports"] = [[i,0]]
        frame = dict(schema="workspace-routing-v1", tol=.0001,
                     bounds=[0,0,20,20], metals=[], nets=nets, reuseNets=bool(mode))
        if mode == 2:
            frame.update(schema="workspace-frame-v1", seq=i+1)
            if i:
                frame.update(base=i, order=[None,*range(1,len(nets))], nets=nets[:1])
        frames.append(json.dumps(frame,separators=(",",":")))
    streams.append(("\n".join(frames)+"\n").encode())
times = [[], [], []]
for r in range(7):
    for k in [(r+i)%3 for i in range(3)]:
        start = time.perf_counter()
        out = subprocess.check_output([binary,"--workspace-worker"], input=streams[k])
        if r:
            times[k].append((time.perf_counter()-start)*1000)
        rows = list(map(json.loads,out.splitlines()))
        assert [x.pop("net_hits") for x in rows] == [0]+[15*bool(k)]*9
        assert all(x["findings"]==[] and x["opens"]==x["drops"]==0 for x in rows)
print(json.dumps({label:dict(median_ms=round(statistics.median(t),3),bytes=len(s))
                  for label,t,s in zip(("full","cached_full","cached_delta"),times,streams)}))
