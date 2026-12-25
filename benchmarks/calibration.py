import json
from pathlib import Path
DEFAULT=0.15
def update_threshold(history, current=DEFAULT):
    ratios=[float(x) for x in history if 0<=float(x)<=100]
    if not ratios:return current
    r=sum(ratios[-5:])/min(5,len(ratios)); target=current
    if r<0.25: target-=0.02
    elif r>0.75: target+=0.02
    return round(min(0.5,max(0.05,target)),2)


def update_file(path, ratio):
    import os
    import tempfile
    p = Path(path)
    with open(str(p)+".lock", "a") as lock:
        if os.name == "posix":
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            data = json.loads(p.read_text())
            if not 0.05 <= data["threshold"] <= .5 or not isinstance(data["history"], list):
                raise ValueError
            history = [float(v) for v in data["history"]]
        except (FileNotFoundError, ValueError, KeyError, TypeError):
            data, history = {"threshold": DEFAULT}, []
        data["history"] = (history + [float(ratio)])[-20:]
        data["threshold"] = update_threshold(data["history"], data["threshold"])
        with tempfile.NamedTemporaryFile(dir=p.parent, delete=False, mode="w") as tmp:
            json.dump(data, tmp, allow_nan=False)
        os.replace(tmp.name, p)
        return data
