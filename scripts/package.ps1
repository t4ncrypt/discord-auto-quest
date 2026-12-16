$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json
$outDir = Join-Path $root 'dist'
$zipPath = Join-Path $outDir "tancrypt-auto-quest-$($manifest.version).zip"

$files = @(
    'manifest.json',
    'background.js',
    'quest-code.js',
    'quest-home.js',
    'quest-home.css',
    'user-agent-override.js',
    'rules.json',
    'popup',
    'assets',
    'LICENSE',
    'PRIVACY.md',
    'README.md'
) | ForEach-Object { Join-Path $root $_ }

New-Item -ItemType Directory -Force -Path $outDir | Out-Null
if (Test-Path $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
Compress-Archive -LiteralPath $files -DestinationPath $zipPath -CompressionLevel Optimal

Write-Host "Built $zipPath"
