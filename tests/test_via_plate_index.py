"""Independent checks for the native workspace spatial indexes."""
import json
import random
import subprocess
from pathlib import Path

BIN = Path(__file__).resolve().parents[1]/"target/release/floorplan-core"


def audit(nets=(), metals=(), tol=0):
    data = dict(schema="workspace-routing-v1", tol=tol, bounds=[-10, -10, 10, 10],
                nets=nets, metals=metals)
    return json.loads(subprocess.check_output([BIN], input=json.dumps(data), text=True))


def test_via_bridge_boundary():
    # Only a shared M2 via pair can bridge the M1 and M3 top wires.
    for vertical in (True, False):
        for reverse in (True, False):
            for gap, opens in [(1.15, 0), (1.150001, 1)]:
                x, y = (0, gap) if vertical else (gap, 0)
                vias = [dict(x=0, y=0, size=2, layers=["M1", "M2"]),
                        dict(x=x, y=y, size=.1, layers=["M2", "M3"])]
                wires = [dict(layer=layer, rect=[a, b, a+.01, b+.01], width=.1,
                              role="sig", ends=[[a, b]])
                         for layer, a, b in [("M1", 0, 0), ("M3", x, y)]]
                net = dict(net="N", top=2, wires=wires, vias=vias, ports=[], boxes=[])
                if reverse:
                    vias.reverse()
                report = audit([net])
                assert (report["opens"], report["drops"]) == (opens, 0)
                for via in vias:
                    via["layers"].remove("M2")
                assert audit([net])["opens"] == 1


def test_large_via_endpoint_and_equal_size_pair():
    vias = [dict(x=0, y=0, size=2, layers=["M1", "M2"]),
            dict(x=1, y=0, size=2, layers=["M2", "M3"])]
    wires = [dict(layer="M1", rect=[0, 0, 1.66, .1], width=.1,
                  role="sig", ends=[[1.65, 0], [1.66, 0]]),
             dict(layer="M3", rect=[1, 0, 2, .1], width=.1, role="sig", ends=[])]
    report = audit([dict(net="N", top=2, wires=wires, vias=vias, ports=[], boxes=[])])
    assert report["opens"] == 0 and report["drops"] == 1
    assert report["findings"][0]["x"] == 1.66


def test_plate_order_and_counts_against_brute_force():
    rng = random.Random(214)
    for vertical in (True, False):
        metals = []
        for i in range(180):
            x, y = rng.randrange(-4, 6), rng.randrange(-2, 2)
            if vertical:
                x, y = y, x
            metals.append(dict(layer="M"+str(i%3), source=str(i%7),
                               net="A/IMPORTED" if i%9 == 0 else str(i%11),
                               role="device_plate" if i%2 else "sig",
                               rect=[x, y, x+rng.randrange(1, 6), y+rng.randrange(1, 6)]))
        for tol in (0, 1):
            expected = []
            for i, a in enumerate(metals):
                if a["role"] != "device_plate":
                    continue
                for j, b in enumerate(metals):
                    if b["role"] == "device_plate" and j <= i:
                        continue
                    if a["layer"] != b["layer"] or a["net"] == b["net"]:
                        continue
                    if a["source"] == b["source"] and "A/IMPORTED" in (a["net"], b["net"]):
                        continue
                    u, v = a["rect"], b["rect"]
                    depth = min(min(u[d+2], v[d+2])-max(u[d], v[d]) for d in (0, 1))
                    if depth > tol:
                        expected.append(dict(type="device_plate_short", layer=a["layer"],
                                             srcA=a["source"], srcB=b["source"],
                                             netA=a["net"], netB=b["net"], overlap=depth))
            report = audit(metals=metals, tol=tol)
            assert report["plates"] == len(expected) > 100
            assert report["findings"] == expected[:100]
