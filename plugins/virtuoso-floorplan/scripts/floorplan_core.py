"""Optional adapter for the Rust floorplan-core binary.

The adapter keeps OA/SKILL and VCLI orchestration in Python while delegating
pure plan metrics to the deterministic Rust core when it is installed.
"""
from __future__ import annotations
import json, os, subprocess
from pathlib import Path


def analyze(plan: dict, binary: str | None = None) -> dict:
    binary = binary or os.environ.get("FLOORPLAN_CORE_BIN", "floorplan-core")
    proc = subprocess.run([binary], input=json.dumps(plan), text=True,
                          capture_output=True, check=True)
    return json.loads(proc.stdout)


def analyze_if_available(plan: dict, binary: str | None = None) -> dict | None:
    try:
        return analyze(plan, binary)
    except (FileNotFoundError, subprocess.CalledProcessError, json.JSONDecodeError):
        return None
