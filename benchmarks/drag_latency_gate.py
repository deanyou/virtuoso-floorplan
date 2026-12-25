#!/usr/bin/env python3
"""Score the unchanged end-to-end drag samples, without filtering outliers."""
import argparse
import json
import math
from pathlib import Path
from statistics import median


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def stats(values):
    ordered = sorted(values)

    def rank(num, den):
        return ordered[(num * len(ordered) + den - 1) // den - 1]

    return {"p50": median(ordered), "p95": rank(95, 100),
            "p99": rank(99, 100), "p99_9": rank(999, 1000), "max": ordered[-1],
            "atMost50": sum(v <= 50 for v in ordered), "samples": len(ordered)}


def score(data, rounds=5, samples=200, p99_limit=50.0, regression_pct=0.0):
    if rounds < 1 or samples < 1:
        raise ValueError("rounds and samples must be positive")
    if not finite(p99_limit) or not finite(regression_pct) or min(p99_limit, regression_pct) < 0:
        raise ValueError("invalid latency or regression limit")
    if not isinstance(data, dict) or data.get("wiresAdded") != 100000 or data.get("warmSamplesPerRound") != samples:
        raise ValueError("unexpected workload metadata")
    groups = data["scored"]
    if not isinstance(groups, dict) or len(groups) != 2 or "baseline" not in groups:
        raise ValueError("expected baseline and exactly one candidate")
    candidate = next(key for key in groups if key != "baseline")
    result = {}
    for key, runs in groups.items():
        if not isinstance(runs, list) or len(runs) != rounds or any(not isinstance(r, dict) for r in runs) or [r["round"] for r in runs] != list(range(1, rounds + 1)):
            raise ValueError(f"{key}: missing, duplicate or unordered rounds")
        pooled = []
        for r in runs:
            if r.get("diagnosticOnly") or r.get("deferredEvidence"):
                raise ValueError(f"{key}: diagnostic-only session cannot be scored")
            values = r["timings"]
            if not isinstance(values, list) or len(values) != samples or not all(finite(v) and v >= 0 for v in values):
                raise ValueError(f"{key}: invalid sample count or timing")
            if r.get("backend") != "rust" or r.get("visible", 0) < 1024 or r.get("unique") != 12:
                raise ValueError(f"{key}: incomplete 100k fixture metadata")
            pooled.extend(values)
        result[key] = {"pooled": stats(pooled), "rounds": [stats(r["timings"]) for r in runs]}
    baseline = result["baseline"]["pooled"]
    current = result[candidate]["pooled"]
    gates = {"absoluteP99": current["p99"] <= p99_limit}
    for key in ("p99", "p99_9", "max"):
        gates[f"noRegression_{key}"] = current[key] <= baseline[key] * (1 + regression_pct / 100)
    return {"candidate": candidate, "limits": {"p99Ms": p99_limit, "regressionPct": regression_pct},
            "metrics": result, "gates": gates, "passed": all(gates.values())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument("--samples", type=int, default=200)
    parser.add_argument("--p99-ms", type=float, default=50)
    parser.add_argument("--regression-pct", type=float, default=0)
    args = parser.parse_args()
    try:
        data = json.loads(args.evidence.read_text(encoding="utf8"))
        result = score(data, args.rounds, args.samples, args.p99_ms, args.regression_pct)
    except (OSError, ValueError, TypeError, KeyError) as exc:
        parser.exit(2, f"invalid evidence: {exc}\n")
    print(json.dumps(result, indent=2, allow_nan=False))
    raise SystemExit(0 if result["passed"] else 1)


if __name__ == "__main__":
    main()
