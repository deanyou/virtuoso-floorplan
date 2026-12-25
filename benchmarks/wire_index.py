"""Compare released/previous binary and the indexed binary on sparse long nets.

Both binaries receive identical requests; compare complete evidence before timing.
Pass the previous binary as the first argument.
"""
import json
from pathlib import Path
import statistics
import subprocess
import sys
import time

old = Path(sys.argv[1]).resolve()
new = Path(__file__).resolve().parents[1]/"target/release/floorplan-core"
for count in (250, 2000, 10000):
    wires = [dict(layer="M1", rect=[i*2,0,i*2+1,1], width=.2,
                  role="sig", ends=[[i*2,0],[i*2+1,1]]) for i in range(count)]
    net = dict(net="N", top=count, wires=wires, vias=[], ports=[], boxes=[])
    data = json.dumps(dict(schema="workspace-routing-v1", tol=.0001,
                           bounds=[0,0,2*count,2], nets=[net], metals=[])).encode()
    expected = json.loads(subprocess.check_output([old], input=data))
    times = [[],[]]
    for i in range(6):
        for k in (i%2,1-i%2):
            start = time.perf_counter()
            actual = json.loads(subprocess.check_output([(old,new)[k]], input=data))
            if i:
                times[k].append((time.perf_counter()-start)*1000)
            assert actual == expected
    before,after = map(statistics.median,times)
    print(json.dumps(dict(wires=count,linear_ms=round(before,3),indexed_ms=round(after,3),
                          speedup=round(before/after,2))))
