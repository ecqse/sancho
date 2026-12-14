$ErrorActionPreference = 'SilentlyContinue'
# e2e one-shot runner: kill stale mock on 8791 -> clean profile -> start mock -> run e2e -> stop mock
# NOTE: the 8791 step NEVER kills an electron process (aborts instead) - see step 0 below.
# NOTE: raw report is written as UTF-8 (see below). Do NOT switch to Tee-Object:
# PS 5.1 Tee-Object writes UTF-16LE (BOM FF FE) and tools/check-e2e.js reads the file as latin1,
# the interleaved NUL bytes break every key/value regex -> "NO REPORT FOUND".
set-location $PSScriptRoot
if (Test-Path Env:ELECTRON_RUN_AS_NODE) { Remove-Item Env:ELECTRON_RUN_AS_NODE }
# 0. reclaim port 8791 from a stale mock -- but NEVER kill an electron: that process may be the live
#    chat session (same rule as test\e2e-flash-run.ps1; keep the two scripts in sync). Abort instead:
#    a mock we cannot kill would make the whole run meaningless (the e2e app would talk to it).
$conns = Get-NetTCPConnection -LocalPort 8791 -State Listen
foreach ($c in $conns) {
    $owner = Get-Process -Id $c.OwningProcess
    if ($owner -and $owner.ProcessName -eq 'electron') {
        Write-Host ('E2E-ABORT: port 8791 is held by electron pid=' + $owner.Id + ' (live session? refusing to kill it) - handle it by hand, then rerun')
        exit 5
    }
    if ($owner) { Write-Host ('killed stale mock pid=' + $owner.Id + ' name=' + $owner.ProcessName) }
    Stop-Process -Id $c.OwningProcess -Force
}
if ($conns) { Start-Sleep -Milliseconds 800 }

# Redirect the mock's stdout/stderr to a file: it prints one "HIT <branch>" line per request, and
# that log is the ONLY evidence for "which branch took this request". With -WindowStyle Hidden and no
# redirect those lines went nowhere, so test\_mock_out.log stayed stale for days and once nearly led
# to a wrong conclusion (reading a 3-day-old log as if it were this run's). Keep it per-run.
$m = Start-Process -FilePath node -ArgumentList 'test\mock-server.js' -PassThru -WindowStyle Hidden -RedirectStandardOutput 'test\_mock_out.log' -RedirectStandardError 'test\_mock_err.log'
Start-Sleep -Seconds 1
# 1-3. ATTEMPT LOOP: clear old reports + clear profile + run + hand the result to the judge.
#      Why a loop (batch 47, 2026-10-20): this window is ALWAYS ON TOP under MINICHAT_E2E
#      (see createWindow in src/main/main.js), so it sits in front of the user for ~1 minute and
#      gets minimized by reflex. As soon as Chromium decides the window is not on screen it throttles
#      rAF to ~1fps -> the paint-based assertions go red and the judge reports "env red / exit 3"
#      (= NOT MEASURED). Both real runs today did exactly that (firstOffAt=12.8s / 5.3s, minNow=true).
#      One silent retry is the cheapest fix; it must NEVER turn that env-red into a pass.
#      NOTE: keep every quoted string here ASCII-ONLY. PS 5.1 reads a BOM-less .ps1 as GBK, so a
#      UTF-8 Chinese string has its byte pairs eaten and the quotes with them -> the whole file stops
#      parsing ("The string is missing the terminator"). Measured 2026-10-20 with a Chinese version
#      of this very block. Chinese belongs in comments/docs, not in .ps1 literals.
$maxAttempts = 1
if (-not $env:MINICHAT_E2E_NO_RETRY) { $maxAttempts = 2 }
Write-Host ('E2E-NOTE: opening an ALWAYS-ON-TOP e2e window for ~1 min (max ' + $maxAttempts + ' attempt(s)).')
Write-Host '          Please DO NOT minimize or cover it: once it leaves the screen Chromium throttles rAF to ~1fps'
Write-Host '          and the paint-based assertions become NOT MEASURED (check-e2e: ENV-RED, exit 3).'

$verdict = 4
for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    if ($attempt -gt 1) {
        Write-Host ('E2E-RETRY: attempt 1 was NOT MEASURED (env-red, exit 3) -> retrying as attempt ' + $attempt + '. Keep that window on screen this time.')
    }
    # 1. delete the OLD reports first: a stale file would let the judge hand out a fake green
    Remove-Item -Force test\_e2e_raw.txt
    Remove-Item -Force test\_e2e_report.json

    # 2b. fresh profile for every attempt (a dirty user data dir manufactures fake failures)
    Remove-Item -Recurse -Force test\userdata-e2e
    if (Test-Path test\userdata-e2e) {
        Write-Host 'E2E-ABORT: test\userdata-e2e is still there (locked by a stale electron?) - run aborted instead of testing on dirty profile'
        $verdict = 3
        break
    }

    # 2c. WS_OUTSIDE (repo-external workspace used by the trust / study scenes).
    #     The scenario comments say this runner creates it -- it never did (found 2026-12).
    #     Create it, and remove ONLY the study write-target leftover: a stale
    #     study-should-not-exist.txt from an older run makes studyToolWriteLeftNoFile
    #     permanently red (the on-disk fact it checks is polluted by history, not by this run).
    #     Do NOT wipe the whole dir: e2e-tool-test.txt is a product of the trust scene.
    $wsOutside = Join-Path (Split-Path $PSScriptRoot -Parent) 'minichat-e2e-ws-outside'
    New-Item -ItemType Directory -Force -Path $wsOutside | Out-Null
    Remove-Item -Force (Join-Path $wsOutside 'study-should-not-exist.txt')

    # 3. run the e2e instance, echo its console output, rebuild the UTF-8 raw report
    $env:MINICHAT_E2E = 'test\e2e-scenario.js'
    $raw = npx electron . --user-data-dir=test\userdata-e2e 2>&1 | Out-String
    Write-Host $raw
    $raw | Set-Content -Path test\_e2e_raw.txt -Encoding UTF8

    # the judge prefers the UTF-8 JSON written by main.js; the txt is only a fallback
    # (reading it as latin1 mangles Chinese and drops keys).
    if (Test-Path test\_e2e_report.json) {
        Write-Host 'E2E-REPORT-OK: json captured (test\_e2e_report.json)'
    } elseif (Select-String -Path test\_e2e_raw.txt -Pattern 'E2E-REPORT' -Quiet) {
        Write-Host 'E2E-RAW-OK: json missing, only the txt report was captured'
        Write-Host '            -> NOT a pass: the judge reads JSON only (the txt path loses keys). exit 4.'
        $verdict = 4
        break
    } else {
        Write-Host 'E2E-RAW-MISSING: no E2E-REPORT in the run output (see console above)'
        $verdict = 4
        break
    }

    # 4. HAND THE JUDGE'S VERDICT OUT AS OUR OWN EXIT CODE (added in batch 47).
    #    Before this, the script only checked "did the JSON appear?" and then exited 0 - so a report
    #    carrying winOnScreen=false (env red), or even a real product red, still made `npm run e2e`
    #    return 0. And `npm run e2e` is the command people actually type; the judge's opinion was only
    #    visible by separately typing `npm run check:e2e`. That already fooled a run today (both e2e
    #    runs were really exit 3 but were read as "both green").
    #    Judge codes: 0 green / 1 product red / 2 report missing or unreadable / 3 env red (not measured).
    node tools/check-e2e.js
    $verdict = $LASTEXITCODE
    if ($verdict -ne 3) { break }
}

Stop-Process -Id $m.Id -Force

switch ($verdict) {
    0 { Write-Host 'E2E-VERDICT: GREEN - exit 0 (no unexpected falsy values in the report)' }
    1 { Write-Host 'E2E-VERDICT: PRODUCT-RED - exit 1 (see the "unexpected fail" line above; this is NOT an environment issue)' }
    2 { Write-Host 'E2E-VERDICT: REPORT-UNREADABLE - exit 2 (report missing or unparsable)' }
    3 { Write-Host 'E2E-VERDICT: NOT-MEASURED - exit 3 (the window left the screen, so the paint-based keys were never measured; this is NOT a pass)' }
    4 { Write-Host 'E2E-VERDICT: NO-REPORT - exit 4 (report was not written in the expected shape)' }
    default { Write-Host ('E2E-VERDICT: CHECKER-ERROR - exit ' + $verdict) }
}
if ($verdict -eq 3) {
    Write-Host '           Before rerunning: node tools/fps-probe.js tells you whether this desktop produces frames at all.'
}
exit $verdict
