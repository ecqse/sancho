$ErrorActionPreference = 'SilentlyContinue'
# e2e for image externalisation (job 4). This file must stay PURE ASCII:
# PowerShell 5.1 reads a BOM-less UTF-8 file as ANSI(GBK); CJK comments desync the decoder,
# swallow line endings and merge the next line into the comment -> syntax error (trap 13).
#
# flow: fresh profile <- v2 fixture (image embedded as base64)
#   run#1 paste scenario  : migration runs, old image renders, paste a new image, persist a ref message
#   run#2 restart scenario: same profile, old + new images must both still render
#   print store.json size / blob file count before+after so "store must not grow with images" is visible
set-location $PSScriptRoot
if (Test-Path Env:ELECTRON_RUN_AS_NODE) { Remove-Item Env:ELECTRON_RUN_AS_NODE }

$profile = 'test\userdata-blobs'
$store = Join-Path $profile 'store.json'
$blobDir = Join-Path $profile 'blobs'
$fixture = 'test\fixtures\store-v2-1img.json'

# clean profile + drop stale reports (a stale report would hand out a fake green)
Remove-Item -Recurse -Force $profile
Remove-Item -Force test\_e2e_blobs_1.json
Remove-Item -Force test\_e2e_blobs_2.json
New-Item -ItemType Directory -Force -Path $profile | Out-Null
Copy-Item $fixture $store -Force

function Count-Blobs() {
    return @(Get-ChildItem -Recurse -File $blobDir -ErrorAction SilentlyContinue).Count
}
function Store-Bytes() {
    if (Test-Path $store) { return (Get-Item $store).Length } else { return -1 }
}

Write-Host ("STORE-BYTES-BEFORE=" + (Store-Bytes))
Write-Host ("BLOB-FILES-BEFORE=" + (Count-Blobs))

function Run-Scenario($scenario, $reportFile) {
    Remove-Item -Force $reportFile
    $env:MINICHAT_E2E = $scenario
    $env:MINICHAT_E2E_REPORT = $reportFile
    $raw = npx electron . --user-data-dir=$profile 2>&1 | Out-String
    Write-Host $raw
    if (Test-Path $reportFile) { Write-Host ("REPORT-OK " + $reportFile) }
    else { Write-Host ("REPORT-MISSING " + $reportFile); exit 4 }
}

Run-Scenario 'test\e2e-blobs-paste.js' 'test\_e2e_blobs_1.json'
Write-Host ("STORE-BYTES-AFTER-PASTE=" + (Store-Bytes))
Write-Host ("BLOB-FILES-AFTER-PASTE=" + (Count-Blobs))

Run-Scenario 'test\e2e-blobs-restart.js' 'test\_e2e_blobs_2.json'
Write-Host ("STORE-BYTES-AFTER-RESTART=" + (Store-Bytes))
Write-Host ("BLOB-FILES-AFTER-RESTART=" + (Count-Blobs))

# store.json must not contain any STRUCTURED image dataUrl any more.
# NOTE: the plain text "data:image" still appears inside the fixture's tool-result body (a styles.css
# excerpt) - that is user data and must stay byte-identical, so match the structured form only.
$hit = Select-String -Path $store -Pattern '"url"\s*:\s*"data:image' -Quiet
Write-Host ("STORE-HAS-IMAGE-DATA-URL=" + [bool]$hit)
$blobBytes = (Get-ChildItem -Recurse -File $blobDir -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
if (-not $blobBytes) { $blobBytes = 0 }
Write-Host ("BLOB-BYTES-TOTAL=" + $blobBytes)

Write-Host 'BLOBS-E2E-DONE'
