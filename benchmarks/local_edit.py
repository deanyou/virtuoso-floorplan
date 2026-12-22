"""Time one 100k-wire net in three independent Rust workers, checking every report."""
from contextlib import ExitStack
import json
from pathlib import Path
from statistics import median
import subprocess
from time import perf_counter

BIN = Path(__file__).resolve().parents[1]/"target/release/floorplan-core"


def wire(i, moved=False):
    x = (i//4)*10 + i%4
    y = 4 if moved else 0
    return dict(layer="M1", rect=[x,y,x+1,y+.2], width=.2, role="sig",
                ends=[[x,y],[x+1,y]])


def run(size=100_000, edits=8):
    wires = [wire(i) for i in range(size)]
    net = dict(net="N", top=size, wires=wires, vias=[], ports=[], boxes=[])
    common = dict(bounds=[0,0,3*size,10], tol=.0001, metals=[], graph_stats=True)
    modes = ("full", "cached_input", "patch")
    timing = {mode: [] for mode in modes}
    sizes = {mode: [] for mode in modes}
    rebuilt, checks = [], []
    with ExitStack() as stack:
        workers = {mode: stack.enter_context(subprocess.Popen(
            [BIN,"--workspace-worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE))
            for mode in modes}
        for step in range(edits+1):
            idx = (step//2 if step%2 else max(0,step//2-1))*4+1
            wires[idx] = wire(idx, bool(step%2))
            frames = dict(full=dict(common, schema="workspace-routing-v1", nets=[net]),
                          cached_input=dict(common, schema="workspace-routing-v1", nets=[net],
                                            reuseNets=True),
                          patch=dict(common, schema="workspace-frame-v1", seq=step+1, nets=[net]))
            if step:
                frames["patch"].update(base=step, order=[{"from":0,"wires":[[idx,wires[idx]]]}],
                                       nets=[])
            reports = {}
            for mode in modes[step%3:]+modes[:step%3]:
                worker = workers[mode]
                payload = (json.dumps(frames[mode], separators=(",",":"))+"\n").encode()
                start = perf_counter()
                worker.stdin.write(payload)
                worker.stdin.flush()
                line = worker.stdout.readline()
                timing[mode].append((perf_counter()-start)*1000)
                sizes[mode].append(len(payload))
                row = json.loads(line)
                stats = row.pop("graph_stats")
                checked = row.pop("endpoint_checks")
                if step and mode != "full":
                    assert 0 < checked <= 8, checked
                assert row["schema"] == "workspace-evidence-v1"
                if mode == "patch":
                    assert row.pop("seq") == step+1
                    checks.append(checked)
                    rebuilt.append(stats["rebuilt_wires"])
                if step and mode != "full":
                    assert stats["local_nets"] == 1
                    assert stats["rebuilt_wires"] == (4 if step%2 else 1)
                reports[mode] = row
            assert reports["full"] == reports["cached_input"] == reports["patch"]
            assert reports["full"]["findings"][0]["islands"] == size//4 + 2*(step%2)
    return dict(wires=size, edits=edits, rebuilt=rebuilt, endpoint_checks=checks,
                modes={m:dict(cold_ms=round(timing[m][0],3),
                              edit_ms=round(median(timing[m][1:]),3),
                              edit_bytes=median(sizes[m][1:])) for m in modes})


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
