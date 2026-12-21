"""VCLI-safe adapter for the optional Rust floorplan core."""
from __future__ import annotations
import hashlib, json, os, subprocess
from typing import Any

class FloorplanCoreError(RuntimeError): pass

def base_fingerprint(plan: dict[str, Any]) -> str:
    payload = json.dumps(plan, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return "sha256:" + hashlib.sha256(payload).hexdigest()

def _evidence(plan: dict, result: dict, backend: str, fallback: bool, error: str | None = None) -> dict:
    return {"schema":"evidence-v1", "backend":backend, "fallback":fallback,
            "base_fingerprint":base_fingerprint(plan), "plan_hash":result.get("plan_hash"),
            "metrics":result.get("metrics", {}), **({"error":error} if error else {})}

def analyze(plan: dict, binary: str | None = None, timeout: float = 10.0) -> dict:
    binary = binary or os.environ.get("FLOORPLAN_CORE_BIN", "floorplan-core")
    try:
        proc = subprocess.run([binary], input=json.dumps(plan), text=True, capture_output=True,
                              timeout=timeout, check=True)
        result = json.loads(proc.stdout)
        if result.get("schema") != "evidence-v1" or not result.get("plan_hash"):
            raise FloorplanCoreError("invalid evidence-v1 response")
        return _evidence(plan, result, "rust", False)
    except (FileNotFoundError, subprocess.CalledProcessError, subprocess.TimeoutExpired,
            json.JSONDecodeError, FloorplanCoreError) as exc:
        raise FloorplanCoreError(str(exc)) from exc

def analyze_with_fallback(plan: dict, binary: str | None = None, timeout: float = 10.0) -> dict:
    try:
        return analyze(plan, binary, timeout)
    except FloorplanCoreError as exc:
        # The fallback is deliberately limited to the safe read-only metrics already defined.
        instances = plan.get("instances", [])
        area = sum(max(0.0, i.get("bbox", {}).get("width", 0.0)) * max(0.0, i.get("bbox", {}).get("height", 0.0)) for i in instances)
        return _evidence(plan, {"plan_hash": base_fingerprint(plan), "metrics":{"area":area, "overlap_area":None, "hpwl":None}}, "python-fallback", True, str(exc))

def plan_check(plan: dict, expected_base_fingerprint: str | None = None, **kwargs) -> dict:
    actual = base_fingerprint(plan)
    if expected_base_fingerprint and expected_base_fingerprint != actual:
        return {"schema":"evidence-v1", "status":"rejected", "reason":"base_fingerprint_mismatch", "expected_base_fingerprint":expected_base_fingerprint, "base_fingerprint":actual}
    evidence = analyze_with_fallback(plan, **kwargs)
    evidence["status"] = "ok" if not evidence["fallback"] else "degraded"
    return evidence
