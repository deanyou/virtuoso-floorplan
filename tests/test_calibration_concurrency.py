import json, multiprocessing
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).parents[1]/'benchmarks'))
from calibration import update_file
def worker(p,v): update_file(p,v)
def test_concurrent_updates_and_rollback(tmp_path):
 p=str(tmp_path/'calibration.json'); jobs=[multiprocessing.Process(target=worker,args=(p,.1+i*.02)) for i in range(4)]
 [j.start() for j in jobs]; [j.join() for j in jobs]
 data=json.loads(Path(p).read_text()); assert .05<=data['threshold']<=.5 and len(data["history"])==4
 Path(p).write_text('{bad'); from calibration import update_file
 # corrupted state is replaced by a safe default
 data=update_file(p,.5); assert .05<=data['threshold']<=.5
