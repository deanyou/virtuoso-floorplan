import json
import os
import shutil
import subprocess

from test_workspace_rust import ROOT, BIN, publish


def test_preview_isolation_and_full_parity(tmp_path):
    work, reference = tmp_path/"work", tmp_path/"reference"
    publish(work)
    shutil.copytree(work, reference)
    subprocess.run(["node", ROOT/"tests/preview.cjs", work, reference, BIN],
                   check=True, timeout=30)


def test_jsonl_preview(tmp_path):
    work = tmp_path/"work"
    publish(work)
    checker = ROOT/"plugins/virtuoso-floorplan/scripts/check_routing.js"
    source = work/"dist/routing-plan.js"
    original = source.read_bytes()
    cmd = ["node", checker, work, "--edits"]
    env = dict(os.environ, FLOORPLAN_CORE_BIN=BIN)
    edit = dict(base=0, index=0, coords=[100,100,101,100])
    payload = json.dumps(edit)+"\n"
    path = tmp_path/"edits.jsonl"
    path.write_text(payload)
    proc = subprocess.run([*cmd,path], text=True, capture_output=True, env=env, timeout=10)
    reports = list(map(json.loads,proc.stdout.splitlines()))
    assert [r["seq"] for r in reports] == [0,1]
    assert reports[0]["fingerprint"] == reports[1]["fingerprint"]
    assert proc.returncode == int(not reports[-1]["report"]["ok"])
    assert reports[-1]["report"]["connectivityBackend"] == "rust"
    edit["fingerprint"] = reports[0]["fingerprint"]
    proc = subprocess.run([*cmd,"-"], input=json.dumps(edit)+"\n"+payload, text=True,
                          capture_output=True, env=env, timeout=10)
    assert proc.returncode == 2 and "stale" in proc.stderr
    assert list(map(json.loads,proc.stdout.splitlines())) == reports
    assert source.read_bytes() == original


def test_preview_worker_exit(tmp_path):
    if os.name != "posix":
        import pytest
        pytest.skip("executable fixture needs POSIX")
    work = tmp_path/"work"
    publish(work)
    checker = ROOT/"plugins/virtuoso-floorplan/scripts/check_routing.js"
    shim = tmp_path/"one-shot"
    shim.write_text("#!/usr/bin/env python3\n"
                    "import os, subprocess, sys\n"
                    "line = sys.stdin.buffer.readline()\n"
                    "sys.stdout.buffer.write(subprocess.check_output("
                    "[os.environ['REAL_CORE'], '--workspace-worker'], input=line))\n")
    shim.chmod(0o755)
    payload = "".join(json.dumps(dict(base=i, index=0, coords=[100+i,100,101+i,100]))+"\n"
                      for i in range(2))

    def run(binary):
        proc = subprocess.run(["node", checker, work, "--edits", "-"], input=payload,
                              env=dict(os.environ, FLOORPLAN_CORE_BIN=binary, REAL_CORE=BIN),
                              capture_output=True, text=True, timeout=10)
        assert proc.returncode in (0, 1), proc.stderr
        return [json.loads(line)["report"] for line in proc.stdout.splitlines()]

    rows = run(str(shim))
    assert [r["connectivityBackend"] for r in rows] == ["rust", "js", "js"]
    assert rows[1:] == run("")[1:]
