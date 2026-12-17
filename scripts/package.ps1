$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json
$version = $manifest.version
$stage = Join-Path $root 'dist\stage'
$dist = Join-Path $root 'dist'
$zipPath = Join-Path $dist "tancrypt-auto-quest-$version.zip"

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage -Force | Out-Null

$items = @(
    'manifest.json',
    'background.js',
    'page-hooks.js',
    'quest-code.js',
    'quest-home.js',
    'quest-home.css',
    'rules.json',
    'popup',
    'options',
    'assets',
    'LICENSE',
    'PRIVACY.md',
    'README.md'
)

foreach ($item in $items) {
    $src = Join-Path $root $item
    if (-not (Test-Path $src)) { throw "Missing $item" }
    Copy-Item $src -Destination $stage -Recurse -Force
}

if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($file in Get-ChildItem $stage -Recurse -File) {
        $full = $file.FullName
        $entryName = $full.Substring($stage.Length).TrimStart('\', '/').Replace('\', '/')
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive,
            $full,
            $entryName,
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    }
} finally {
    $archive.Dispose()
}

Write-Host "Built $zipPath"
