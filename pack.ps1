# Build CiteBeat into dist/unpacked (for loading in a browser) and
# dist/citebeat-<version>.zip (for store submission). Windows counterpart of
# pack.sh; scripts/test_crosscheck_flow.mjs checks both ship the same files.
#
# Usage: powershell -ExecutionPolicy Bypass -File pack.ps1
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$version = (Get-Content manifest.json -Raw | ConvertFrom-Json).version
$out = 'dist\unpacked'
$zip = "dist\citebeat-$version.zip"

if (Test-Path $out) { Remove-Item -Recurse -Force $out }
if (Test-Path $zip) { Remove-Item -Force $zip }
New-Item -ItemType Directory -Path $out -Force | Out-Null

# Files that belong to the extension. Keep in step with pack.sh.
Copy-Item manifest.json, background.js, crosscheck.js, openalex.js -Destination $out
foreach ($d in @('icons', 'popup', 'options', 'share', '_locales')) {
  Copy-Item -Recurse $d -Destination (Join-Path $out $d)
}
Get-ChildItem -Recurse -Force $out -Include '.DS_Store' | Remove-Item -Force -ErrorAction SilentlyContinue

Compress-Archive -Path (Join-Path $out '*') -DestinationPath $zip -CompressionLevel Optimal -Force

Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $zip).Path)
$count = $z.Entries.Count
$names = $z.Entries | ForEach-Object { $_.FullName }
$z.Dispose()

Write-Output 'Built:'
Write-Output "  - $out\   (load unpacked here)"
Write-Output "  - $zip   ($count entries)"

# importScripts() fails the whole worker if the file is absent, so check.
$missing = @('manifest.json', 'background.js', 'crosscheck.js', 'openalex.js') | Where-Object { $names -notcontains $_ }
if ($missing) { throw "zip is missing: $($missing -join ', ')" }
