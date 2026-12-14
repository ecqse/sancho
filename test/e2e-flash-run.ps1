$ErrorActionPreference = 'SilentlyContinue'
Set-Location $PSScriptRoot\..
$log = Join-Path $PSScriptRoot '_e2e_run.log'
Set-Content -Path $log -Value ('START ' + (Get-Date -Format 'HH:mm:ss')) -Encoding UTF8

function Note($m) {
    Add-Content -Path $log -Value $m -Encoding UTF8
}

# --- 1. kill ONLY the 8791 mock, never electron (electron = the live chat session) ---
$conns = Get-NetTCPConnection -LocalPort 8791 -State Listen
foreach ($c in $conns) {
    $p = Get-Process -Id $c.OwningProcess
    if ($p -and $p.ProcessName -ne 'electron') {
        Note ('killed stale mock pid=' + $p.Id + ' name=' + $p.ProcessName)
        Stop-Process -Id $p.Id -Force
    } elseif ($p) {
        Note ('REFUSE to kill pid=' + $p.Id + ' (electron) - would end the session')
    }
}

# --- 2. clean e2e user data dir (stale data causes false failures) ---
Remove-Item -Recurse -Force (Join-Path $PSScriptRoot 'userdata-e2e')
Note 'userdata-e2e cleaned'

# --- 3. start mock server (plain node, so its process name is node, not electron) ---
$mock = Start-Process -FilePath 'node' -ArgumentList 'test\mock-server.js' -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $PSScriptRoot '_mock_out.log') -RedirectStandardError (Join-Path $PSScriptRoot '_mock_err.log')
$ready = $false
for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if (Get-NetTCPConnection -LocalPort 8791 -State Listen) { $ready = $true; break }
}
if (-not $ready) {
    Note 'MOCK FAILED TO START'
    Note (Get-Content (Join-Path $PSScriptRoot '_mock_err.log') -Raw)
    if ($mock) { Stop-Process -Id $mock.Id -Force }
    Add-Content -Path $log -Value 'DONE rc=1' -Encoding UTF8
    exit 1
}
Note ('mock ready pid=' + $mock.Id)

# --- 4. run e2e in a SEPARATE instance (MINICHAT_E2E bypasses single-instance lock) ---
Remove-Item Env:ELECTRON_RUN_AS_NODE
$env:MINICHAT_E2E = 'test\e2e-scenario.js'
$exe = Join-Path $PSScriptRoot '..\node_modules\electron\dist\electron.exe'
$raw = & $exe . --user-data-dir='test\userdata-e2e' 2>&1 | Out-String
Remove-Item Env:MINICHAT_E2E
Set-Content -Path (Join-Path $PSScriptRoot '_e2e_raw.txt') -Value $raw -Encoding UTF8
Note 'electron e2e instance exited'

# --- 5. stop ONLY the mock we started (by pid, never by name) ---
Stop-Process -Id $mock.Id -Force
Note ('mock stopped pid=' + $mock.Id)

Add-Content -Path $log -Value ('DONE rc=0 at ' + (Get-Date -Format 'HH:mm:ss')) -Encoding UTF8
