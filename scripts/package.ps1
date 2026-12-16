$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json
$outDir = Join-Path $root 'dist'
$zipPath = Join-Path $outDir "tancrypt-auto-quest-$($manifest.version).zip"

$items = @(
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
)

$files = foreach ($item in $items) {
    $path = Join-Path $root $item
    if (Test-Path -LiteralPath $path -PathType Container) {
        Get-ChildItem -LiteralPath $path -Recurse -File
    } else {
        Get-Item -LiteralPath $path
    }
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

New-Item -ItemType Directory -Force -Path $outDir | Out-Null
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

$rootFull = (Resolve-Path -LiteralPath $root).Path.TrimEnd('\') + '\'
$archive = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($file in $files) {
        $full = $file.FullName
        $entryName = $full.Substring($rootFull.Length).Replace('\', '/')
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
