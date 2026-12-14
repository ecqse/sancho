# restart.ps1 - restart ONLY this checkout's dev instance (one-shot).
#
# Why scoped (rewritten 2026-09-15): the old body was `Stop-Process -Name electron -Force`,
# which kills EVERY electron process on the box. Sancho conversations live inside electron
# instances, so that one command took down every open conversation of every instance
# (in-flight generations end up as 'stopped, incomplete'), not just this dev instance.
# This version kills only processes whose executable path equals THIS checkout's
# node_modules\electron\dist\electron.exe:
#   * covers the main process plus its renderer/gpu/utility children (same executable);
#   * leaves other checkouts' electron instances alone, and the packaged Sancho.exe too.
# Opt-in escape hatch: -All restores the old kill-everything behaviour.
# -DryRun lists what would be stopped and exits (nothing is killed) - use it before trusting it.
# Still run it from an EXTERNAL terminal: this checkout's dev instance may be the window
# you are talking to Sancho through.
# NOTE (trap 13): keep this file pure ASCII - PS 5.1 reads a BOM-less UTF-8 file as ANSI/GBK.
param(
  [switch]$All,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'

if (-not (Test-Path $exe)) {
  Write-Host "electron not found: $exe  (run npm install first)" -ForegroundColor Red
  exit 1
}

# Collect targets. ExecutablePath is the discriminator: our main process and all its
# children are the same binary, so matching on the full path cannot hit other checkouts.
$pids = @()
if ($All) {
  Write-Host '-All: every electron.exe will be stopped (this DOES hit other checkouts).' -ForegroundColor Yellow
  $pids = @(Get-Process -Name electron -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
} else {
  try {
    $pids = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction Stop |
      Where-Object { $_.ExecutablePath -eq $exe } |
      Select-Object -ExpandProperty ProcessId)
  } catch {
    Write-Host 'Get-CimInstance unavailable, falling back to Get-Process (match by .Path).' -ForegroundColor Yellow
    foreach ($p in @(Get-Process -Name electron -ErrorAction SilentlyContinue)) {
      $pPath = $null
      try { $pPath = $p.Path } catch { $pPath = $null }
      if ($pPath -eq $exe) { $pids += $p.Id }
    }
  }
}

if ($pids.Count -eq 0) {
  Write-Host "No running instance of this checkout ($exe)."
} else {
  Write-Host ("Targets: {0} process(es) of this checkout - PID {1}" -f $pids.Count, ($pids -join ','))
}

if ($DryRun) {
  Write-Host '[DryRun] nothing was stopped.'
  exit 0
}

if ($pids.Count -gt 0) {
  foreach ($procId in $pids) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }
  # wait for the processes to really go away (max 8s) so file handles are released before npm start
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline) {
    $alive = @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 300
  }
  Start-Sleep -Seconds 1
} else {
  Start-Sleep -Seconds 1
}

if (Test-Path Env:ELECTRON_RUN_AS_NODE) { Remove-Item Env:ELECTRON_RUN_AS_NODE }
Set-Location $root
Start-Process powershell -ArgumentList '-NoExit','-Command',"cd '$root'; npm start"
Write-Host 'Sancho restarted in a new window (only this checkout was stopped).'
