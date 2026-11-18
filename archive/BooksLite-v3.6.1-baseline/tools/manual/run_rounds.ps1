param(
  [string[]]$Rounds = @('a')
)
$ErrorActionPreference = 'Continue'
$proj = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # tools/manual -> project root
if (-not (Test-Path (Join-Path $proj '.venv'))) { $proj = 'C:\Users\POEM H\Documents\deepseek-harness\default-workspace\bookslite' }
$py = Join-Path $proj '.venv\Scripts\python.exe'
$node = 'C:\Users\POEM H\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$manual = Join-Path $proj '.manual'
$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:PYTHONIOENCODING = 'utf-8'

foreach ($r in $Rounds) {
  $roundDir = Join-Path $manual "round-$r"
  Remove-Item -Recurse -Force $roundDir -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force $roundDir | Out-Null
  $m = @{ a = 1; b = 2; c = 3; d = 4; e = 5 }
  $idx = $m[$r]; if (-not $idx) { $idx = 9 }
  $port = 18700 + $idx
  $dataDir = Join-Path $roundDir 'data'
  Write-Host "===== 第 $r 轮：端口 $port，数据目录 $dataDir ====="
  $serverPy = Join-Path $proj 'books\server.py'
  $argLine = "`"$serverPy`" --port $port --host 127.0.0.1 --data-dir `"$dataDir`""
  $srv = Start-Process -FilePath $py -ArgumentList $argLine -PassThru `
    -RedirectStandardOutput (Join-Path $roundDir 'server.log') `
    -RedirectStandardError (Join-Path $roundDir 'server.err')
  $ok = $false
  for ($i = 0; $i -lt 80; $i++) {
    try { $h = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2; if ($h.ok) { $ok = $true; break } } catch { }
    Start-Sleep -Milliseconds 250
  }
  if (-not $ok) { Write-Host "!! 服务未启动，跳过"; try { Stop-Process -Id $srv.Id -Force } catch {}; continue }

  $env:BASE_URL = "http://127.0.0.1:$port"
  $env:ROUND_DIR = $roundDir
  $env:ROUND_NAME = "round-$r"
  $env:CDP_PORT = "$(9400 + $idx)"
  & $node (Join-Path $PSScriptRoot "round_$r.mjs") 2>&1 | Tee-Object -FilePath (Join-Path $roundDir 'run.log')
  Write-Host "第 $r 轮结束，日志：$roundDir\run.log"
  try { Stop-Process -Id $srv.Id -Force -ErrorAction SilentlyContinue } catch { }
  Start-Sleep -Milliseconds 500
}
