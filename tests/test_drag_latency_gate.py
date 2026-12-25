import importlib.util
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
