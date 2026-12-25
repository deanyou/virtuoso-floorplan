#!/usr/bin/env python3
"""Collect a fresh run_drag_replay output directory into gate evidence."""
import argparse
import json
from pathlib import Path

from drag_latency_gate import finite, score

METRICS = ("timings", "dispatchMs", "moveMs", "releaseMs", "keyUpMs", "awaitMs",
           "paintMs", "presentationMs", "serverMs", "auditMs", "renderReady", "inputQueueMs")


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def collect(directory, candidate_label, diagnostics=()):
    if not candidate_label or candidate_label == "baseline":
        raise ValueError("candidate label must distinguish the trial")
    manifest = read(directory / "manifest.json")
    if (manifest.get("wiresAdded") != 100000 or manifest.get("warmSamplesPerRound") != 200
            or manifest.get("order") != ["AB", "BA", "AB", "BA", "AB"]):
        raise ValueError("unexpected replay manifest")
    groups = {}
    for side, label in (("baseline", "baseline"), ("candidate", candidate_label)):
        runs = []
        for i in range(1, 6):
            raw = read(directory / f"{side}-{i}.json")
            if raw.get("diagnosticOnly") is not False or raw.get("deferredEvidence"):
                raise ValueError(f"{side}-{i}: scored replay must explicitly be non-diagnostic")
            for key in METRICS:
                values = raw[key]
                if len(values) != 200 or not all(finite(v) and v >= 0 for v in values):
                    raise ValueError(f"{side}-{i}: incomplete or invalid {key}")
            runs.append(dict(round=i, diagnosticOnly=False, backend=raw["backend"],
                             unique=raw["unique"], visible=raw["visible"],
                             **{key: raw[key] for key in METRICS}))
        groups[label] = runs
    extra = {}
    for name, path in diagnostics:
        if not name or name in extra:
            raise ValueError("empty or duplicate diagnostic name")
        raw = read(path)
        if raw.get("diagnosticOnly") is not True:
            raise ValueError(f"{name}: expected opt-in diagnostic")
        extra[name] = raw
    evidence = {"baselineRevision": manifest["baseline"]["revision"],
                "candidate": candidate_label, "wiresAdded": 100000, "warmSamplesPerRound": 200,
                "manifest": manifest, "scored": groups, "diagnostic": extra}
    # A measured performance failure is valid evidence. Missing/invalid data is not.
    score(evidence)
    return evidence


def compact_pretty(value, level=0):
    pad, inner = "  " * level, "  " * (level+1)
    if isinstance(value, dict) and value:
        return "{\n" + ",\n".join(inner + json.dumps(k) + ": " + compact_pretty(v, level+1)
                                 for k, v in value.items()) + "\n" + pad + "}"
    if isinstance(value, list) and any(isinstance(v, (dict, list)) for v in value):
        # Keep per-sample diagnostic objects compact; expand scored sessions.
        if all(v is None or isinstance(v, dict) and "round" not in v for v in value):
            return "[\n" + ",\n".join(inner + json.dumps(v, separators=(",", ":"), allow_nan=False)
                                     for v in value) + "\n" + pad + "]"
        return "[\n" + ",\n".join(inner + compact_pretty(v, level+1) for v in value) + "\n" + pad + "]"
    return json.dumps(value, separators=(",", ":"), allow_nan=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--candidate-label", required=True)
    parser.add_argument("--diagnostic", action="append", default=[], metavar="NAME=FILE")
    args = parser.parse_args()
    try:
        diagnostics = [(name, Path(path)) for name, path in (s.split("=", 1) for s in args.diagnostic)]
        data = collect(args.directory, args.candidate_label, diagnostics)
        with args.output.open("x", encoding="utf8") as f:
            f.write(compact_pretty(data) + "\n")
    except (OSError, ValueError, TypeError, KeyError) as exc:
        parser.exit(2, f"invalid replay: {exc}\n")


if __name__ == "__main__":
    main()
