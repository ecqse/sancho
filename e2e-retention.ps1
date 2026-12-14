$ErrorActionPreference = 'SilentlyContinue'
# e2e for retention tiers (user checklist item 5). This file must stay PURE ASCII:
# PowerShell 5.1 reads a BOM-less UTF-8 file as ANSI(GBK); CJK comments desync the decoder,
# swallow line endings and merge the next line into the comment -> syntax error (trap 13).
#
# WHY TWO LAUNCHES: the cleanup runs once, at startup, on purpose (it must not delete anything while
# the user is looking at that conversation - see src/main/retention.js). So the destructive path
# "startup -> read tier -> really delete sessions -> persist -> collect orphan blobs" can only be
# observed on the NEXT launch. Same two-run shape as e2e-blobs.ps1 (migration/restart).
#
# flow: fresh profile + three 8-day-old files (debug json / run log / plaintext backup).
# The run log is AUDIT data: it must SURVIVE every tier (user decision 2026-12: keep all audit
# and agent-trace material forever). So it is a "must still be there" probe, not a "must be gone" one.
#   run#1 seed   : write 4 sessions (stale 8d / long-lived / fresh / undated) + 1 real blob,
#                  set tier=7d and turn on "sessions too", exit (before-quit flush persists it)
#   run#2 verify : applyRetention runs at startup -> assert the in-process truth + the UI wording;
#                  this script then asserts the ON-DISK truth (the renderer cannot see the filesystem)
set-location $PSScriptRoot
if (Test-Path Env:ELECTRON_RUN_AS_NODE) { Remove-Item Env:ELECTRON_RUN_AS_NODE }

$profile = 'test\userdata-retention'
$store = Join-Path $profile 'store.json'
$debugDir = Join-Path $profile 'debug'
$logsDir = Join-Path $profile 'logs'
$blobDir = Join-Path $profile 'blobs'
$oldDebug = Join-Path $debugDir 'old-e2e.json'
$oldLog = Join-Path $logsDir 'old-e2e.log'
$oldBackup = Join-Path $profile 'store.backup-e2e-old.json'

# clean profile + drop stale reports (a stale report would hand out a fake green)
Remove-Item -Recurse -Force $profile
Remove-Item -Force test\_e2e_retention_1.json
Remove-Item -Force test\_e2e_retention_2.json
New-Item -ItemType Directory -Force -Path $debugDir | Out-Null
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

# three files older than the 7d tier: two are copies (must go), one is audit data (must stay)
'{"note":"old debug copy"}' | Set-Content -Path $oldDebug -Encoding UTF8
'old log line'             | Set-Content -Path $oldLog -Encoding UTF8
'{"version":3}'            | Set-Content -Path $oldBackup -Encoding UTF8
$old = (Get-Date).AddDays(-8)
Get-Item $oldDebug  | ForEach-Object { $_.LastWriteTime = $old }
Get-Item $oldLog    | ForEach-Object { $_.LastWriteTime = $old }
Get-Item $oldBackup | ForEach-Object { $_.LastWriteTime = $old }

function Run-Scenario($scenario, $reportFile) {
    Remove-Item -Force $reportFile
    $env:MINICHAT_E2E = $scenario
    $env:MINICHAT_E2E_REPORT = $reportFile
    $raw = npx electron . --user-data-dir=$profile 2>&1 | Out-String
    Write-Host $raw
    if (Test-Path $reportFile) { Write-Host ("REPORT-OK " + $reportFile) }
    else { Write-Host ("REPORT-MISSING " + $reportFile); exit 4 }
}

Run-Scenario 'test\e2e-retention-seed.js' 'test\_e2e_retention_1.json'
Run-Scenario 'test\e2e-retention-verify.js' 'test\_e2e_retention_2.json'

# --- the ON-DISK truth (the renderer has no filesystem access) ---
# TRUTH SOURCE = store.db, NOT store.json (fixed 2026-12). On a fresh profile the startup
# background migration switches to the SQLite primary directly, so the JSON branch never
# runs and store.json is NEVER CREATED (the profile only holds store.db). The old version
# matched store.json bytes -> five assertions against a nonexistent file -> all red while
# the product was fine (in-process assertions green). Byte-matching store.db is NOT an
# option either: SQLite keeps deleted payloads in free pages / -wal, so bytes would read
# "deleted" as "still there". Query live rows via SQL instead.
# The probe is pure node (node:sqlite builtin), opens the db READ-ONLY, prints ASCII
# KEY=VALUE lines. Missing/unopenable db = RED (exit 2), never a silent green.
$probeOut = & node tools\retention-disk-probe.js $profile 2>&1 | Out-String
Write-Host $probeOut
if ($probeOut -notmatch 'PROBE-OK') {
    Write-Host 'RETENTION-E2E-FAILED: disk probe could not read the truth source (store.db)'
    exit 6
}
function Probe-Flag($key) { return [bool]($probeOut -match ($key + '=True')) }
$hasStale = Probe-Flag 'HAS-STALE'
# NOTE: these markers are pure ASCII, so matching a file read as ANSI is safe here.
# (probe prints the KEY=VALUE facts above; no store.json read here anymore)
$hasFresh = Probe-Flag 'HAS-FRESH'
$hasLong = Probe-Flag 'HAS-LONGLIVED'
$hasUndated = Probe-Flag 'HAS-UNDATED'
$tierOnDisk = Probe-Flag 'TIER-7D'
# (old store.json byte-matching removed: truth source is store.db, see probe above)
$debugGone = -not (Test-Path $oldDebug)
$logKept = Test-Path $oldLog
$backupGone = -not (Test-Path $oldBackup)
# store.json may legitimately NOT exist on a fresh profile (db primary from birth).
# The "store itself must never disappear" guarantee is about the TRUTH SOURCE: store.db.
$storeAlive = Test-Path (Join-Path $profile 'store.db')
# NOTE: blobs/ is SHARDED (<first-2-hex>/<hash>.png): without -Recurse, -File only sees the
# top level -> the count is ALWAYS 0. The first version of this script forgot it, so the "were the
# orphan blobs collected?" check printed 0 no matter what the product did (proved by the negative
# probe: with the sessions flag off, the session survived and its image stayed on disk - still 0).
# A vacuous assertion has the same shape as the mute failures this repo keeps hitting (trap 53).
$blobCount = @(Get-ChildItem -Recurse -File $blobDir -ErrorAction SilentlyContinue).Count
Write-Host ("STORE-HAS-STALE=" + $hasStale)
Write-Host ("STORE-HAS-FRESH=" + $hasFresh)
Write-Host ("STORE-HAS-LONGLIVED=" + $hasLong)
Write-Host ("STORE-HAS-UNDATED=" + $hasUndated)
Write-Host ("TIER-ON-DISK-7D=" + $tierOnDisk)
Write-Host ("DEBUG-OLD-REMOVED=" + $debugGone)
Write-Host ("LOG-OLD-KEPT=" + $logKept)
Write-Host ("BACKUP-OLD-REMOVED=" + $backupGone)
Write-Host ("STORE-ITSELF-ALIVE=" + $storeAlive)
Write-Host ("BLOB-FILES-AFTER=" + $blobCount)

# A gate, not a printout: "look at the numbers yourself" is how a red run gets read as green.
# Expected: the stale session is gone from the file, the three keepers are still in it, the tier stuck,
# the three old copies are gone, the truth source (store.db) is alive, and the orphan blob was collected.
$fails = @()
if ($hasStale) { $fails += 'stale-1 still in store.db' }
if (-not $hasFresh) { $fails += 'fresh-1 missing from store.db' }
if (-not $hasLong) { $fails += 'longlived-1 missing from store.db' }
if (-not $hasUndated) { $fails += 'undated-1 missing from store.db' }
if (-not $tierOnDisk) { $fails += 'retention tier not persisted as 7d' }
if (-not $debugGone) { $fails += 'old debug copy not removed' }
if (-not $logKept) { $fails += 'old run log was auto-pruned (audit data must be kept forever)' }
if (-not $backupGone) { $fails += 'old plaintext backup not removed' }
if (-not $storeAlive) { $fails += 'store.db itself disappeared (the truth source must never be deleted)' }
if ($blobCount -ne 0) { $fails += ('orphan blob not collected: files=' + $blobCount) }
if ($fails.Count -gt 0) {
    Write-Host ('RETENTION-E2E-FAILED: ' + ($fails -join ' | '))
    exit 6
}
Write-Host 'RETENTION-E2E-DONE'
