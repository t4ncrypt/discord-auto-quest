$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json
$outDir = Join-Path $root 'dist'
$stage = Join-Path $outDir 'build'
$zipPath = Join-Path $outDir "tancrypt-auto-quest-$($manifest.version).zip"

if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules\javascript-obfuscator'))) {
    throw "Build deps missing. Run 'npm install' in the repo root first."
}

# Build the obfuscated staging copy (dist/build) before zipping.
& node (Join-Path $PSScriptRoot 'obfuscate.js')
if ($LASTEXITCODE -ne 0) { throw "Obfuscation step failed with exit code $LASTEXITCODE." }

$items = @(
    'manifest.json',
    'background.js',
    'collector-core.js',
    'collector.js',
    'injected.js',
    'auth-hook.js',
    'version.js',
    'quest-code-core.js',
    'quest-code-runners.js',
    'quest-code.js',
    'quest-home-core.js',
    'quest-home-widget.js',
    'quest-home.js',
    'quest-home.css',
    'user-agent-override.js',
    'rules.json',
    'popup',
    'options',
    'assets',
    'LICENSE',
    'PRIVACY.md',
    'README.md'
)

$files = foreach ($item in $items) {
    $path = Join-Path $stage $item
    if (-not (Test-Path -LiteralPath $path)) { throw "Missing staged item: $item" }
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

$stageFull = (Resolve-Path -LiteralPath $stage).Path.TrimEnd('\') + '\'
$archive = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($file in $files) {
        $full = $file.FullName
        $entryName = $full.Substring($stageFull.Length).Replace('\', '/')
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
