import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]/'benchmarks'))
from calibration import update_threshold
def test_threshold_bounded_and_stable():
 t=.15
 for _ in range(30): t=update_threshold([.1]*5,t)
 assert .05<=t<=.5
 assert update_threshold([.5]*5,.15)==.15
def test_history_feedback_direction():
 assert update_threshold([.01]*5,.15)<.15
 assert update_threshold([1.5]*5,.15)>.15
def test_performance_regression_matrix_exists():
    assert Path(__file__).parents[1].joinpath('benchmarks/adaptive_overlap_matrix.py').exists()
