"""Compare workspace evidence and elapsed times against a prior release binary."""
import json
from pathlib import Path
import statistics
import subprocess
import sys
import time

NEW = Path(__file__).resolve().parents[1] / "target/release/floorplan-core"


def fixture(kind, n):
    data = dict(schema="workspace-routing-v1", tol=.001, bounds=[0, 0, 10, 2*n],
                nets=[], metals=[])
    if kind == "via":
        vias = [dict(x=0, y=2*i, size=.2, layers=["M1", "M2"]) for i in range(n)]
        wires = [dict(layer="M1", rect=[0, y, .1, y+.1], width=.2, role="sig",
                      ends=[[0, y]]) for y in (0, 2*n-2)]
        data["nets"] = [dict(net="A", top=2, vias=vias, wires=wires, ports=[], boxes=[])]
    else:
        for i in range(n):
            x = 2*(i//2)
            data["metals"].append(dict(layer="M1", rect=[x, 0, x+1, 1], net=str(i),
                                      role="device_plate" if i%2 else "sig", source=str(i)))
    return data


def compare(old, kind, n):
    payload = json.dumps(fixture(kind, n)).encode()
    times = [[], []]
    expected = None
    for r in range(6):
        for k in (r%2, 1-r%2):
            start = time.perf_counter()
            result = subprocess.check_output([(old, NEW)[k]], input=payload, timeout=60)
            elapsed = (time.perf_counter()-start)*1000
            if r:
                times[k].append(elapsed)
            report = json.loads(result)
            if expected is None:
                expected = report
                assert report["plates"] == (n//2 if kind == "plate" else 0)
                assert report["opens"] == int(kind == "via") and report["drops"] == 0
            assert report == expected
    a, b = map(statistics.median, times)
    print(kind, n, f"{a:.3f} -> {b:.3f} ms ({a/b:.2f}x)", flush=True)


def differential(old, count=300):
    """Compare full worker evidence on deterministic mixed, dense and sparse edits."""
    import random
    rng = random.Random(5089)
    frames = []
    for i in range(count):
        step = (.01, .25, 10)[i%3]
        def point():
            return [rng.randint(-20, 20)*step for _ in range(2)]
        def rect():
            x, y = point()
            return [x, y, x+rng.choice([.1, .5, 10]), y+rng.choice([.2, 1, 20])]
        def layer():
            return rng.choice(["M1", "M2", "M3"])
        vias = []
        for j in range(rng.randrange(100)):
            x, y = point()
            vias.append(dict(x=x, y=y, layers=[layer(), layer()], size=rng.choice([.1, .2, 5])))
        wires = [dict(layer=layer(), rect=rect(), width=.2, role="sig", ends=[point()])
                 for _ in range(20)]
        metals = [dict(net=str(j%7), source=str(j), layer=layer(), rect=rect(),
                       role=rng.choice(["device_plate", "sig"])) for j in range(i%75)]
        net = dict(net="N", top=15, wires=wires, vias=vias, boxes=[], ports=[])
        frames.append(json.dumps(dict(schema="workspace-routing-v1", nets=[net], metals=metals,
                                      tol=rng.choice([0, .01, .1]), bounds=[-10,-10,10,10])))
    stream = ("\n".join(frames)+"\n").encode()
    def run(binary):
        out = subprocess.check_output([binary, "--workspace-worker"], input=stream, timeout=60)
        return list(map(json.loads, out.splitlines()))
    before, after = run(old), run(NEW)
    assert len(before) == len(after) == count
    for i, (a, b) in enumerate(zip(before, after)):
        assert a["schema"] == "workspace-evidence-v1" and a == b, i
    print(count, "mixed worker reports matched")


if __name__ == "__main__":
    for kind in ("via", "plate"):
        for size in (250, 2000, 10000):
            compare(Path(sys.argv[1]).resolve(), kind, size)
    differential(Path(sys.argv[1]).resolve())
