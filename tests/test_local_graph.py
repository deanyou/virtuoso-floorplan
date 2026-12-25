import json
import random
import subprocess
from pathlib import Path

from benchmarks.local_edit import run, wire

BIN = Path(__file__).resolve().parents[1]/"target/release/floorplan-core"


def test_local_edit_differential():
    run(400, 8)


def test_graph_invalidation_and_atomic_patch():
    def frame(seq, nets, **extra):
        return dict(schema="workspace-frame-v1", seq=seq, nets=nets, graph_stats=True,
                    tol=0, bounds=[0,0,200,10], metals=[], **extra)

    net = dict(net="A", top=40, wires=[wire(i) for i in range(40)],
               ports=[], boxes=[], vias=[])
    rng = random.Random(1001)
    with subprocess.Popen([BIN, "--workspace-worker"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as proc:
        def send(data):
            proc.stdin.write(json.dumps(data)+"\n")
            proc.stdin.flush()
            return json.loads(proc.stdout.readline())

        send(frame(1,[net]))
        for invalid in ([[1, wire(1, True)], [90, wire(2)]],
                        [[1, wire(1, True)], [1, wire(1)]], []):
            assert send(frame(2, [], base=1, order=[{"from":0,"wires":invalid}])) == {"resync":True}
        assert send(frame(2, [], base=1, order=[0]))["net_hits"] == 1
        local = 0
        for seq in range(3, 63):
            if seq == 4:
                net["wires"].pop()
                net["top"] -= 1
            elif seq == 5:
                net["wires"].append(wire(39))
                net["top"] += 1
            elif seq == 6:
                net["vias"] = [dict(x=2,y=0,size=1,layers=["M1","M2"])]
            elif seq == 7:
                net["vias"] = []
            elif seq == 8:
                for i in range(12):
                    net["wires"][i] = wire(i, True)
            else:
                i = rng.randrange(net["top"])
                item = wire(rng.randrange(net["top"]), bool(seq%2))
                item["layer"] = rng.choice(["M1", "M2"])
                net["wires"][i] = item
            actual = send(frame(seq, [net]))
            stats = actual.pop("graph_stats")
            actual.pop("endpoint_checks")
            local += stats["local_nets"]
            if seq in (4,5,8):
                assert stats == dict(local_nets=0, rebuilt_wires=net["top"])
            expected = send(dict(frame(seq,[net]),schema="workspace-routing-v1",graph_stats=False))
            actual.pop("seq")
            actual.pop("net_hits")
            expected.pop("net_hits")
            assert actual == expected, seq
        assert local >= 45


def test_via_spacing_limits_and_order():
    cuts = [dict(x=0, y=i*0.125, size=None, source="top", net=str(i)) for i in range(150)]
    group = dict(vtype="VIA12", spacing=.125, size=.125, items=cuts)
    data = dict(schema="workspace-routing-v1", tol=0, bounds=[0,0,1,20],
                nets=[], metals=[], cut_groups=[group])
    def check():
        return json.loads(subprocess.check_output([BIN], input=json.dumps(data), text=True))["via_spacing"]
    row = check()
    assert row["count"] == 149
    assert [(v["netA"],v["netB"]) for v in row["findings"]] == [
        (str(i),str(i+1)) for i in range(100)]
    data["tol"] = .125
    assert check()["count"] == 0
    cuts[0]["net"] = "X/IMPORTED"
    cuts[0]["y"] = .125
    assert check() == dict(count=0, imported=1, findings=[])


def test_giant_component_split_falls_back_and_reconnects():
    wires = [dict(layer="M1", rect=[i,0,i+1,1], ends=[], role="sig", width=1)
             for i in range(100)]
    net = dict(net="CHAIN", wires=wires, top=len(wires), vias=[], ports=[], boxes=[])
    frame = dict(schema="workspace-frame-v1", seq=1, graph_stats=True, nets=[net],
                 bounds=[0,0,100,10], tol=0, metals=[])
    stream = [json.dumps(frame)]
    for seq, y in [(2,5), (3,0)]:
        edit = dict(wires[50], rect=[50,y,51,y+1])
        stream.append(json.dumps(dict(frame, base=seq-1, seq=seq, nets=[],
                                      order=[{"from":0,"wires":[[50, edit]]}])))
    rows = list(map(json.loads, subprocess.check_output([BIN,"--workspace-worker"],
                    input="\n".join(stream)+"\n", text=True).splitlines()))
    assert [r["opens"] for r in rows] == [0,1,0]
    assert rows[1]["findings"][0]["islands"] == 3
    assert rows[1]["graph_stats"] == dict(rebuilt_wires=100, local_nets=0)
    # An exact undo now restores the saved index and component labels.
    assert rows[2]["graph_stats"] == dict(rebuilt_wires=0, local_nets=0, restored_nets=1)
    assert rows[2]["net_hits"] == 1 and rows[2]["endpoint_checks"] == 0
    for key in ("opens", "drops", "plates", "findings"):
        assert rows[2][key] == rows[0][key]


def test_endpoint_support_invalidation_and_evidence_order():
    # The child can support the endpoint without bridging the wire islands.
    wires = [dict(wire(i), rect=[i*4,0,i*4+1,1], ends=[[i*4+1,0]]) for i in range(130)]
    peer = dict(wire(0), rect=[1.25,0,2,1], ends=[])
    wires.append(peer)
    net = dict(net="N", top=130, wires=wires, vias=[], ports=[], boxes=[])
    data = dict(schema="workspace-routing-v1", tol=0, nets=[net], metals=[],
                bounds=[0,0,600,10])
    frames = []

    def capture():
        frames.append(json.dumps(dict(data, reuseNets=True, graph_stats=True)))
        frames.append(json.dumps(data))

    capture()
    peer["rect"] = [5.25,0,6,1]
    capture()
    peer["layer"] = "M2"
    capture()
    wires[0]["ends"] = [[0,1]]  # same rectangle, different endpoint
    capture()
    net["ports"] = [[0,1]]
    capture()
    net["ports"] = []
    net["boxes"] = [[0,0,1,1]]
    capture()
    net["boxes"] = []
    net["vias"] = [dict(x=0, y=1, layers=["M1"], size=.2)]
    capture()
    net["vias"] = []
    peer["layer"] = "M1"
    net["top"] = 131  # top-wire support uses 0.12 instead of 0.3
    capture()
    wires[0]["ends"] = [[0,1]]*9
    capture()
    wires[1]["role"] = "dig"
    capture()
    result = subprocess.check_output([BIN,"--workspace-worker"], text=True,
                                     input="\n".join(frames)+"\n", timeout=10)
    rows = list(map(json.loads, result.splitlines()))
    checks = []
    for actual, full in zip(rows[::2], rows[1::2]):
        checks.append(actual.pop("endpoint_checks"))
        actual.pop("graph_stats")
        assert actual == full
        assert len(full["findings"]) == 100
    assert checks == [130,2,1,1,130,130,130,130,9,10]
    assert [r["drops"] for r in rows[::2]] == [129,129,130,130,129,129,129,130,138,138]


def test_persistent_graph_replay_and_invalidation(tmp_path):
    import os

    target = tmp_path / "preview.idx"
    net = dict(net="A", top=1200, wires=[wire(i) for i in range(1200)],
               ports=[], boxes=[], vias=[])
    first = dict(schema="workspace-frame-v1", seq=1, graph_stats=True,
                 tol=.0001, bounds=[0, 0, 5000, 10], nets=[net], metals=[])
    patch = dict(first, seq=2, base=1, nets=[],
                 order=[{"from": 0, "wires": [[1, wire(1, True)]]}])

    def worker(hit):
        payload = json.dumps(first) + "\n" + json.dumps(patch) + "\n"
        rows = subprocess.check_output([BIN, "--workspace-worker"], text=True,
                                       env=dict(os.environ, FLOORPLAN_INDEX_FILE=str(target)),
                                       input=payload, timeout=10).splitlines()
        initial, edited = map(json.loads, rows)
        assert initial["index_hit"] is hit
        assert initial["graph_stats"]["rebuilt_wires"] == (0 if hit else 1200)
        assert edited["graph_stats"]["local_nets"] == 1
        for moved, row in enumerate((initial, edited)):
            wires = net["wires"].copy()
            if moved:
                wires[1] = wire(1, True)
            full = dict(first, schema="workspace-routing-v1", graph_stats=False,
                        nets=[dict(net, wires=wires)])
            expected = json.loads(subprocess.check_output([BIN], text=True,
                                                         input=json.dumps(full), timeout=10))
            for key in ("opens", "drops", "plates", "findings"):
                assert row[key] == expected[key]

    worker(False)
    worker(True)
    target.write_bytes(target.read_bytes()[:64])
    worker(False)
    worker(True)
    net["wires"][10] = wire(10, True)
    worker(False)
    first["tol"] = patch["tol"] = .002
    worker(False)
    first["bounds"][2] += 1
    worker(False)
    worker(True)


def test_uniform_segments_match_expanded_and_delta():
    # Include reversed, vertical and negative coordinates with fractional widths.
    xy = [[-2.5, 0, -4, 0], [-2.5, 3, -2.5, 0], [1, 0, 1, 0]]
    style = dict(width=.375, layer="M2", role="sig")

    def expand(coords):
        x, y, u, v = coords
        h = style["width"] / 2
        return dict(style, ends=[[x, y], [u, v]],
                    rect=[min(x,u)-h, min(y,v)-h, max(x,u)+h, max(y,v)+h])

    def frame(wires):
        net = dict(net="test", top=len(xy), wires=wires, vias=[], ports=[], boxes=[])
        return dict(schema="workspace-frame-v1", seq=1, nets=[net],
                    tol=.001, bounds=[-10,-10,10,10], metals=[])

    def evaluate(*frames):
        stream = "".join(json.dumps(f)+"\n" for f in frames)
        rows = subprocess.check_output([BIN, "--workspace-worker"], input=stream,
                                       text=True, timeout=10)
        return [json.loads(line) for line in rows.splitlines()]

    compact = frame(dict(style, xy=xy))
    full = frame(list(map(expand, xy)))
    edit = expand([1, 0, -2.5, 0])
    delta = dict(full, seq=2, base=1, nets=[], order=[{"from":0, "wires":[[2,edit]]}])
    bad = frame(dict(style, xy=xy, width=0))
    first, second = evaluate(compact, delta)
    assert first == evaluate(full)[0]
    full["nets"][0]["wires"][2] = edit
    assert second == evaluate(dict(full, seq=2))[0]
    assert evaluate(bad) == [{"resync": True}]
