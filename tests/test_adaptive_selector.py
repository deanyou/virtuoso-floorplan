import json, subprocess
from pathlib import Path

def test_candidate_telemetry_and_selection():
    root=Path(__file__).parents[1]; fixtures=root/'benchmarks/fixtures'
    for name in ('adaptive-sparse','adaptive-uniform','adaptive-dense','adaptive-huge'):
        plan=json.loads((fixtures/f'{name}.json').read_text())
        out=json.loads(subprocess.run([str(root/'target/release/floorplan-core')],input=json.dumps(plan),text=True,capture_output=True,check=True).stdout)
        m=out['metrics']; assert m['estimated_candidates']>0; assert m['actual_candidates']>=m['overlap_pairs']; assert m['algorithm'] in ('grid','sweep','hybrid-grid')
