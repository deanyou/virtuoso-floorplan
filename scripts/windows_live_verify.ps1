param([string]$Repo = (Get-Location).Path, [string]$Binary = "floorplan-core.exe")
$ErrorActionPreference = "Stop"
$plan = Join-Path $Repo "tests\fixtures\layout-plan-v1.json"
$evidence = Join-Path $Repo "target\windows-evidence.json"
New-Item (Split-Path $evidence) -ItemType Directory -Force | Out-Null
python "$Repo\plugins\virtuoso-floorplan\scripts\plan_check.py" $plan --binary $Binary --evidence-out $evidence
if ($LASTEXITCODE -ne 0) { throw "plan-check failed: $LASTEXITCODE" }
python -c "import json; x=json.load(open(r'$evidence')); assert x['schema']=='evidence-v1' and x['status'] in ('ok','degraded'); print('windows live plan-check: passed')"
