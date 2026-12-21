"""Small VCLI Router/Verify boundary for floorplan plans.

This module never executes Virtuoso actions. Router calls `preflight_plan`, then
passes the returned evidence to Verify after the live executor completes.
"""
from __future__ import annotations
from typing import Any
from floorplan_core import plan_check, base_fingerprint

def router_preflight(plan: dict[str, Any], expected_base_fingerprint: str | None = None, **kwargs) -> dict[str, Any]:
    evidence = plan_check(plan, expected_base_fingerprint, **kwargs)
    evidence["stage"] = "router.preflight"
    evidence["action"] = "plan-check"
    evidence["read_only"] = True
    return evidence

def verify_plan_evidence(plan: dict[str, Any], evidence: dict[str, Any]) -> dict[str, Any]:
    expected = base_fingerprint(plan)
    checks = {
        "schema": evidence.get("schema") == "evidence-v1",
        "base_fingerprint": evidence.get("base_fingerprint") == expected,
        "plan_hash": bool(evidence.get("plan_hash")),
        "stage": evidence.get("stage") == "router.preflight",
    }
    return {"schema":"verify-v1", "verified":all(checks.values()), "checks":checks,
            "base_fingerprint":expected, "evidence_backend":evidence.get("backend")}
