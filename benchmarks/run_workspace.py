"""Run both Node benchmarks against a disposable published demo."""
import sys
from pathlib import Path
import tempfile
import subprocess

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/"tests"))
from test_workspace_rust import publish, BIN

with tempfile.TemporaryDirectory() as folder:
    work = Path(folder)/"demo"
    publish(work)
    for script in ("workspace_batch.cjs", "edited_workspace.cjs"):
        subprocess.run(["node", ROOT/"benchmarks"/script, work, BIN], check=True)
