import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "benchmarks/drag_latency_gate.py"
SPEC = importlib.util.spec_from_file_location("drag_latency_gate", SCRIPT)
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


def evidence():
    def runs(value):
        return [dict(round=i, backend="rust", visible=1034, unique=12,
                     timings=[value] * 200) for i in range(1, 6)]
    return {"wiresAdded": 100000, "warmSamplesPerRound": 200,
            "scored": {"baseline": runs(45), "candidate": runs(40)}}


def test_nearest_rank_and_no_trimming():
    stats = gate.stats(list(range(1, 1001)))
    assert stats["p99"] == 990
    assert stats["p99_9"] == 999
    assert stats["max"] == 1000
    assert stats["atMost50"] == 50


def test_absolute_and_relative_gates():
    data = evidence()
    assert gate.score(data)["passed"]
    data["scored"]["candidate"][0]["timings"][-1] = 500
    out = gate.score(data)
    assert out["gates"]["absoluteP99"]
    assert not out["gates"]["noRegression_max"]
    assert not out["passed"]
    for r in data["scored"]["candidate"]:
        r["timings"] = [60] * 200
    assert not gate.score(data)["gates"]["absoluteP99"]


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -1, None, True])
def test_invalid_timings_are_not_skipped(bad):
    data = evidence()
    data["scored"]["candidate"][0]["timings"][0] = bad
    with pytest.raises(ValueError):
        gate.score(data)


def test_missing_round_and_fixture_rejected():
    data = evidence()
    data["scored"]["candidate"].pop()
    with pytest.raises(ValueError):
        gate.score(data)
    data = evidence()
    data["scored"]["candidate"][0]["unique"] = 11
    with pytest.raises(ValueError):
        gate.score(data)


def test_diagnostic_sessions_are_not_scored():
    for flag in ("diagnosticOnly", "deferredEvidence"):
        data = evidence()
        data["scored"]["candidate"][0][flag] = True
        with pytest.raises(ValueError, match="diagnostic-only"):
            gate.score(data)


def test_replay_collector_keeps_failed_gate(tmp_path):
    script = SCRIPT.with_name("collect_drag_replay.py")
    directory = tmp_path / "runs"
    directory.mkdir()
    manifest = {"baseline":{"revision":"base"}, "candidate":{"revision":"trial"},
                "wiresAdded":100000, "warmSamplesPerRound":200, "order":["AB","BA","AB","BA","AB"]}
    (directory / "manifest.json").write_text(json.dumps(manifest))
    metrics = ("timings", "dispatchMs", "moveMs", "releaseMs", "keyUpMs", "awaitMs",
               "paintMs", "presentationMs", "serverMs", "auditMs", "renderReady", "inputQueueMs")
    for side, value in (("baseline",40), ("candidate",60)):
        for i in range(1,6):
            data = dict(diagnosticOnly=False, backend="rust", unique=12, visible=1034,
                        **{k:[value]*200 for k in metrics})
            (directory / f"{side}-{i}.json").write_text(json.dumps(data))
    output = tmp_path / "evidence.json"
    args = [sys.executable,str(script),str(directory),str(output),"--candidate-label","trial"]
    subprocess.run(args,check=True)
    assert not gate.score(json.loads(output.read_text()))["passed"]
    raw = json.loads((directory / "candidate-5.json").read_text())
    raw["diagnosticOnly"] = True
    (directory / "candidate-5.json").write_text(json.dumps(raw))
    output.unlink()
    assert subprocess.run(args,capture_output=True).returncode == 2
    assert not output.exists()


def test_replay_runner_rejects_mixed_modes(tmp_path):
    import os
    if not hasattr(os, "sched_getaffinity"):
        pytest.skip("Linux affinity runner")
    repo = SCRIPT.parents[1]
    runner = SCRIPT.with_name("run_drag_replay.sh")
    output = tmp_path / "fresh"
    args = ["bash", str(runner), str(repo), str(repo), "/bin/true", "/bin/true", str(output)]
    env = {**os.environ, "PYTHON":sys.executable, "FLOORPLAN_DIAG_BODY":"1"}
    proc = subprocess.run(args, env=env, capture_output=True, text=True)
    assert proc.returncode == 2 and "cannot enable FLOORPLAN_DIAG_BODY" in proc.stderr
    assert not output.exists()
    cpu = str(min(os.sched_getaffinity(0)))
    env.update(FLOORPLAN_DIAG_BODY="0", FLOORPLAN_DRIVER_CPUS=cpu,
               FLOORPLAN_BROWSER_CPUS=cpu, FLOORPLAN_SERVER_CPUS=cpu)
    proc = subprocess.run(args, env=env, capture_output=True, text=True)
    assert proc.returncode != 0 and "CPU masks overlap" in proc.stderr
    assert not output.exists()
