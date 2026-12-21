import json,os,subprocess
from pathlib import Path
ROOT=Path(__file__).parents[1]
def run(threshold=None):
 p=json.loads((ROOT/'benchmarks/fixtures/adaptive-sparse.json').read_text()); e=os.environ.copy();
 if threshold is None:e.pop('FLOORPLAN_DENSITY_THRESHOLD',None)
 else:e['FLOORPLAN_DENSITY_THRESHOLD']=str(threshold)
 return json.loads(subprocess.run([str(ROOT/'target/release/floorplan-core')],input=json.dumps(p),text=True,capture_output=True,env=e,check=True).stdout)
def test_cold_start_and_cross_process():
 assert run()['schema']=='evidence-v1'; assert run(.10)['schema']=='evidence-v1'
def test_invalid_threshold_rolls_back():
 assert run('invalid')['schema']=='evidence-v1'
