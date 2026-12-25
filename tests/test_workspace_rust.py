"""Exercise the actual demo publisher and Node CLI. Run directly for timing."""
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/virtuoso-floorplan"
DEMO = PLUGIN / "examples/demo"
sys.path.insert(0, str(PLUGIN / "scripts"))
import floorplan
import fp_lib

BIN = str(ROOT / "target/release/floorplan-core")


def publish(work):
    floorplan.publish(work, DEMO/"hierarchy.tsv", DEMO/"graphics.tsv", "demo", "receiver",
                      floorplan.profile_at(DEMO/"profile.json"),
                      routing_seed=json.loads((DEMO/"routing-plan.json").read_text()))


def audit(work, binary=BIN):
    proc = subprocess.run(["node", PLUGIN/"scripts/check_routing.js", work],
                          capture_output=True, env=dict(os.environ, FLOORPLAN_CORE_BIN=binary))
    assert proc.returncode in (0, 1), proc.stderr
    result = json.loads(proc.stdout)
    assert result["connectivityBackend"] == ("rust" if binary == BIN else "js"), proc.stderr
    assert proc.returncode == int(not result["ok"])
    return result


def test_workspace(tmp_path):
    tmp_path = tmp_path/"work"
    publish(tmp_path)
    clean = audit(tmp_path)
    assert clean["ok"] and clean["flattenedMetals"] > 40
    assert audit(tmp_path, "/missing/core")["counts"] == clean["counts"]
    path = tmp_path/"dist/routing-plan.js"
    plan = fp_lib.load_js_object(path)
    top = plan["masters"]["demo/receiver"]
    child = plan["masters"]["demo/input_pair"]
    # Derive the transformed child wire endpoints using the workspace flattener.
    child.update(wires=[["M4","P",0,1,5,1,0.4]], vias=[])
    top.update(wires=[], vias=[], ports=[], guardRings=[])
    fp_lib.save_js_object(path, "ROUTING_PLAN", plan)
    script = """
    const {loadWorkspace}=require('./engine.js');
    const {flattenRouting}=require('./check_routing.js');
    const {model,dist}=loadWorkspace(process.argv[1]);
    require(dist+'/routing-plan.js');
    const m=[];
    flattenRouting(model,global.ROUTING_PLAN,model.root,0,0,0,null,'',m,[]);
    console.log(JSON.stringify(m.find(w=>w.net==='INP').rect));
    """
    a,b,c,d = json.loads(subprocess.check_output(["node","-e",script,tmp_path],cwd=PLUGIN/"scripts"))
    for t in (0.2,0.8):
        x,y = (a+(c-a)*t,(b+d)/2) if c-a>d-b else ((a+c)/2,b+(d-b)*t)
        top["wires"].append(["M4","INP",x,y,x+.1,y,.4])
    fp_lib.save_js_object(path,"ROUTING_PLAN",plan)
    assert audit(tmp_path,"")["counts"]["openNet"] == 1
    assert audit(tmp_path)["counts"]["openNet"] == 0
    child["wires"][0][1] = "N"
    top["wires"].append(["M6","LOOSE",100,100,101,100,2])
    fp_lib.save_js_object(path,"ROUTING_PLAN",plan)
    result = audit(tmp_path)
    assert result["counts"]["openNet"] == 1
    assert result["counts"]["crossHierarchyShort"] >= 1
    assert sum(v["type"]=="floating_drop" and v["net"]=="LOOSE" for v in result["violations"]) == 2


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)/"work"
        publish(work)
        for binary in ("", BIN):
            samples = []
            for _ in range(11):
                start = time.perf_counter()
                assert audit(work, binary)["ok"]
                samples.append((time.perf_counter()-start)*1000)
            print("rust" if binary else "js", "median ms", median(samples[1:]))


def test_worker_batch(tmp_path):
    work = tmp_path/"batch"
    publish(work)
    subprocess.run(["node", ROOT/"benchmarks/workspace_batch.cjs", work, BIN, "2"],
                   check=True, timeout=30)
    stream = subprocess.run([BIN, "--workspace-worker"], input='bad\n{}\n',
                            text=True, capture_output=True, check=True, timeout=5)
    assert [json.loads(line)["error"] for line in stream.stdout.splitlines()] == [
        "invalid workspace request"] * 2


def test_worker_sweep_and_frame_isolation():
    def request(offset):
        wires = [dict(layer=layer, rect=[x, 0, x+1, 1], width=1, role="sig", ends=[])
                 for x, layer in [(offset, "M1"), (0, "M2"), (0, "M1")]]
        return json.dumps(dict(schema="workspace-routing-v1", tol=0, bounds=[0, 0, 4, 4],
                               metals=[], nets=[dict(net="A", top=3, wires=wires,
                                                     vias=[], ports=[], boxes=[])]))
    frames = [request(1), "bad", request(1.002), request(1.0009)]
    proc = subprocess.run([BIN, "--workspace-worker"], input="\n".join(frames)+"\n",
                          text=True, capture_output=True, timeout=5, check=True)
    rows = list(map(json.loads, proc.stdout.splitlines()))
    assert "error" in rows[1]
    assert [rows[i]["findings"][0]["islands"] for i in (0, 2, 3)] == [2, 3, 2]


def test_incremental_cache(tmp_path):
    work = tmp_path/"incremental"
    publish(work)
    subprocess.run(["node", ROOT/"tests/cache.cjs", work, BIN], check=True, timeout=30)


def test_net_cache_invalidation():
    wire = dict(layer="M1", rect=[0, 0, 1, 1], width=.2, role="sig", ends=[[0, 0]])
    net = dict(net="N", top=1, wires=[wire], vias=[], ports=[], boxes=[])
    data = dict(schema="workspace-routing-v1", reuseNets=True, tol=0,
                bounds=[0, 0, 2, 2], nets=[net], metals=[])
    frames = [json.dumps(data)] * 2
    net["ports"].append([0, 0])
    frames.append(json.dumps(data))
    data["tol"] = .01
    frames.append(json.dumps(data))
    data["bounds"][2] = 3
    frames.append(json.dumps(data))
    net["ports"].clear()
    frames.append(json.dumps(data))
    proc = subprocess.run([BIN, "--workspace-worker"], input="\n".join(frames)+"\n",
                          text=True, capture_output=True, timeout=5, check=True)
    rows = list(map(json.loads, proc.stdout.splitlines()))
    assert [x["net_hits"] for x in rows] == [0, 1, 0, 0, 0, 0]
    assert [x["drops"] for x in rows] == [1, 1, 0, 0, 0, 1]


def test_delta_order_delete_and_resync():
    def loose(name):
        wire = dict(layer="M1", rect=[0, 0, 1, 1], width=.2, role="sig", ends=[[0, 0]])
        return dict(net=name, top=1, wires=[wire], vias=[], ports=[], boxes=[])

    def frame(seq, nets, **kwargs):
        return dict(schema="workspace-frame-v1", seq=seq, tol=0, bounds=[0, 0, 2, 2],
                    nets=nets, metals=[], **kwargs)

    a, b, c = map(loose, "ABC")
    stream = [frame(1, [a,b]), frame(2, [c], base=1, order=[1,None,0]),
              frame(3, [], base=2, order=[1]), frame(4, [], base=2, order=[0]),
              frame(4, [], base=3, order=[9]), frame(4, [b]), frame(5, [], base=4, order=[])]
    result = subprocess.check_output([BIN, "--workspace-worker"], text=True,
                                     input="".join(json.dumps(v)+"\n" for v in stream))
    rows = list(map(json.loads, result.splitlines()))
    assert rows[3:5] == [{"resync": True}]*2
    for i, nets in [(0,[a,b]), (1,[b,c,a]), (2,[c]), (5,[b]), (6,[])]:
        full = dict(stream[0], schema="workspace-routing-v1", nets=nets)
        expected = json.loads(subprocess.check_output([BIN], input=json.dumps(full), text=True))
        assert rows[i]["seq"] == stream[i]["seq"]
        for key in ("findings","drops","opens","plates"):
            assert rows[i][key] == expected[key]


def test_delta_cold_worker_recovery_and_context():
    wire = dict(layer="M1", rect=[0, 0, 1, 1], width=.2, role="dig", ends=[[0, 0]])
    net = dict(net="N", top=1, wires=[wire], vias=[], ports=[], boxes=[])
    full = dict(schema="workspace-frame-v1", seq=1, tol=0, bounds=[0, 0, 2, 2],
                nets=[net], metals=[])
    delta = dict(full, seq=2, base=1, order=[0], nets=[], bounds=[1, 1, 2, 2])
    def worker(*frames):
        result = subprocess.check_output([BIN, "--workspace-worker"], text=True, timeout=5,
            input="".join(json.dumps(v)+"\n" for v in frames))
        return list(map(json.loads, result.splitlines()))
    assert worker(full, delta)[1]["drops"] == 0
    assert worker(delta) == [{"resync": True}]
    recovered = dict(full, seq=2, bounds=delta["bounds"])
    assert worker(delta, recovered)[1]["drops"] == 0
    # Failed deltas must leave the acknowledged frame intact.
    invalid = dict(delta, order=[0, 0])
    missing = dict(delta, order=[None])
    extra = dict(delta, nets=[net])
    rows = worker(full, invalid, missing, extra, delta)
    assert rows[1:4] == [{"resync": True}]*3
    assert rows[4]["seq"] == 2 and rows[4]["net_hits"] == 0
    # Geometry/context changes are not hidden by reference reuse.
    again = dict(delta, base=2, seq=3)
    assert worker(full, delta, again)[2]["net_hits"] == 1
