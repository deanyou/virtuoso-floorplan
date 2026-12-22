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
    assert rows[2]["graph_stats"] == dict(rebuilt_wires=1, local_nets=1)
