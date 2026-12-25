#!/usr/bin/env bash
# Same large-workspace harness and release binary for both product checkouts.
set -euo pipefail
if [[ $# != 5 ]]; then
  echo "usage: $0 BASELINE_REPO CANDIDATE_REPO CORE_BIN CHROMIUM_BIN NEW_OUTPUT_DIR" >&2
  exit 2
fi
baseline=$(realpath "$1"); candidate=$(realpath "$2")
core=$(realpath "$3"); browser=$(realpath "$4")
out=$(realpath -m "$5")
harness="$(cd "$(dirname "$0")/.." && pwd)/tests/browser.cjs"
python_bin=$(realpath "$(command -v "${PYTHON:-python}")")
for path in "$core" "$browser" "$python_bin"; do test -x "$path"; done
for repo in "$baseline" "$candidate"; do test -f "$repo/plugins/virtuoso-floorplan/web/app.js"; done
for flag in FLOORPLAN_TRACE_ACK FLOORPLAN_TRACE_FRAME FLOORPLAN_TRACE_TASKS FLOORPLAN_TRACE_GC FLOORPLAN_DIAG_BODY FLOORPLAN_DIAG_DRIVER FLOORPLAN_DEFER_EVIDENCE FLOORPLAN_DIAG_INPUT FLOORPLAN_DIAG_FRAMES FLOORPLAN_SCHED FLOORPLAN_PROFILE; do
  if [[ ${!flag:-0} == 1 ]]; then echo "scored replay cannot enable $flag" >&2; exit 2; fi
done
# All-or-none disjoint affinity masks. A mask is not an exclusive reservation.
driver_cpus=${FLOORPLAN_DRIVER_CPUS:-}
browser_cpus=${FLOORPLAN_BROWSER_CPUS:-}
server_cpus=${FLOORPLAN_SERVER_CPUS:-}
driver=()
if [[ -n $driver_cpus || -n $browser_cpus || -n $server_cpus ]]; then
  "$python_bin" - "$driver_cpus" "$browser_cpus" "$server_cpus" <<'PY'
import os, sys

def cpus(raw):
    if not raw:
        raise ValueError("all three CPU masks must be set")
    result = set()
    for part in raw.split(","):
        bounds = part.split("-")
        if len(bounds) > 2:
            raise ValueError("invalid CPU mask")
        start, end = int(bounds[0]), int(bounds[-1])
        if start < 0 or end < start or end >= (os.cpu_count() or 0):
            raise ValueError("invalid CPU interval")
        result.update(range(start, end + 1))
    return result

masks = [cpus(raw) for raw in sys.argv[1:]]
if any(not mask <= os.sched_getaffinity(0) for mask in masks):
    raise ValueError("CPU mask outside allowed affinity")
if any(a & b for i, a in enumerate(masks) for b in masks[i+1:]):
    raise ValueError("CPU masks overlap")
PY
  for mask in "$driver_cpus" "$browser_cpus" "$server_cpus"; do taskset -c "$mask" true; done
  driver=(taskset -c "$driver_cpus")
fi
mkdir "$out" # Refuse to mix old or partial sessions with a new replay.
export FLOORPLAN_REAL_BROWSER="$browser" FLOORPLAN_REAL_PYTHON="$python_bin"
export FLOORPLAN_BROWSER_CPUS="$browser_cpus" FLOORPLAN_SERVER_CPUS="$server_cpus"
if [[ ${#driver[@]} -gt 0 ]]; then
  cat > "$out/browser-role.sh" <<'WRAPPER'
#!/bin/sh
exec taskset -c "$FLOORPLAN_BROWSER_CPUS" "$FLOORPLAN_REAL_BROWSER" "$@"
WRAPPER
  cat > "$out/python-role.sh" <<'WRAPPER'
#!/bin/sh
exec taskset -c "$FLOORPLAN_SERVER_CPUS" "$FLOORPLAN_REAL_PYTHON" "$@"
WRAPPER
  chmod +x "$out/browser-role.sh" "$out/python-role.sh"
  export FLOORPLAN_BROWSER_BIN="$out/browser-role.sh" PYTHON="$out/python-role.sh"
else
  export FLOORPLAN_BROWSER_BIN="$browser" PYTHON="$python_bin"
fi
export FLOORPLAN_CORE_BIN="$core" FLOORPLAN_BROWSER_100K=1 FLOORPLAN_DRAGS=200 EXPECT_PRESENTATION=1
"$python_bin" - "$baseline" "$candidate" "$core" "$browser" "$harness" "$driver_cpus" "$browser_cpus" "$server_cpus" > "$out/manifest.json" <<'PY'
import hashlib, json, os, pathlib, subprocess, sys
baseline,candidate,core,browser,harness,driver_cpus,browser_cpus,server_cpus=sys.argv[1:]
def checkout(repo):
    p=pathlib.Path(repo)
    return {"revision":subprocess.check_output(["git","-C",repo,"rev-parse","HEAD"],text=True).strip(),
            "appSha256":hashlib.sha256((p/"plugins/virtuoso-floorplan/web/app.js").read_bytes()).hexdigest()}
def sha(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()
print(json.dumps({"baseline":checkout(baseline),"candidate":checkout(candidate),
    "coreSha256":sha(core),"browser":subprocess.check_output([browser,"--version"],text=True).strip(),
    "harnessSha256":sha(harness),"affinity":{"driver":driver_cpus,"browser":browser_cpus,"server":server_cpus,
    "allowed":sorted(os.sched_getaffinity(0))},"exclusiveCpuReservation":False,
    "wiresAdded":100000,"warmSamplesPerRound":200,"order":["AB","BA","AB","BA","AB"]},indent=2))
PY
for round in 1 2 3 4 5; do
  if (( round%2 )); then order=(baseline candidate); else order=(candidate baseline); fi
  for side in "${order[@]}"; do
    echo "round $round $side"
    repo=$baseline; [[ $side == candidate ]] && repo=$candidate
    FLOORPLAN_PLUGIN_ROOT="$repo/plugins/virtuoso-floorplan" FLOORPLAN_INDEX_FILE="$out/index-$side-$round" \
      "${driver[@]}" node "$harness" > "$out/$side-$round.json" 2>"$out/$side-$round.err"
  done
done
