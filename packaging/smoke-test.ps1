# Start the built exe, check the page and API work, then quit it through the API.
param([Parameter(Mandatory = $true)][string]$Exe)
$ErrorActionPreference = 'Stop'
$data = Join-Path $env:RUNNER_TEMP ("td-" + [guid]::NewGuid())
$env:TASKDESK_DATA = $data
$p = Start-Process -FilePath $Exe -ArgumentList '--no-open' -PassThru
try {
  $port = $null
  for ($i = 0; $i -lt 90 -and -not $port; $i++) {
    Start-Sleep -Milliseconds 500
    $sf = Join-Path $data 'server.json'
    if (Test-Path $sf) { $port = (Get-Content $sf -Raw | ConvertFrom-Json).port }
  }
  if (-not $port) { throw "server.json was never written - the exe did not start" }
  $base = "http://127.0.0.1:$port"
  $html = $null
  for ($i = 0; $i -lt 20 -and -not $html; $i++) {
    try { $html = (Invoke-WebRequest -UseBasicParsing "$base/" -TimeoutSec 3).Content } catch { Start-Sleep -Milliseconds 500 }
  }
  if ($html -notmatch '<title>') { throw "Page did not load" }
  $js = (Invoke-WebRequest -UseBasicParsing "$base/app.js").Content
  if ($js.Length -lt 10000) { throw "app.js missing from bundle" }
  $st = Invoke-RestMethod "$base/api/state"
  if ($null -eq $st.prefs) { throw "State API broken" }
  $set = Invoke-RestMethod "$base/api/settings"
  "packaged=$($set.packaged) dataDir=$($set.dataDir)"
  if (-not $set.packaged) { throw "Not running in packaged mode" }
  $body = '{"rev":' + $st.rev + ',"state":' + ($st | ConvertTo-Json -Depth 20 -Compress) + '}'
  Invoke-RestMethod -Method Post "$base/api/state" -Headers @{ 'X-TaskDesk' = '1' } -ContentType 'application/json' -Body $body | Out-Null
  if (-not (Test-Path (Join-Path $data 'tasks.json'))) { throw "Saving tasks failed" }
  Invoke-RestMethod -Method Post "$base/api/quit" -Headers @{ 'X-TaskDesk' = '1' } -ContentType 'application/json' -Body '{}' | Out-Null
  if (-not $p.WaitForExit(15000)) { throw "Quit did not stop the program" }
  "OK: $Exe (port $port)"
}
finally {
  $log = Join-Path $data 'taskdesk.log'
  if (Test-Path $log) { "---- taskdesk.log ----"; Get-Content $log }
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
}
