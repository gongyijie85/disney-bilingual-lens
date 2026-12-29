# Verify the actual two install archives produced by build.ps1, without installing/publishing.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json).version
$relativeFiles = @(
    'LICENSE',
    'THIRD-PARTY-NOTICES.md',
    'licenses/marsteel-disney-plus-dual-subtitles-MIT.txt',
    'licenses/Shik3i-KoalaSync-MIT.txt'
)
Add-Type -AssemblyName System.IO.Compression.FileSystem
foreach ($name in "disney-bilingual-lens-$version-chromium.zip", "disney-bilingual-lens-$version-firefox.xpi") {
    $archive = [IO.Compression.ZipFile]::OpenRead((Join-Path (Join-Path $root 'dist') $name))
    try {
        foreach ($relative in $relativeFiles) {
            $entry = $archive.Entries | Where-Object { $_.FullName.Replace([char]92, [char]47) -eq $relative } | Select-Object -First 1
            if (-not $entry) { throw "$name missing $relative" }
            $stream = $entry.Open()
            $hasher = [Security.Cryptography.SHA256]::Create()
            try {
                $actual = ([BitConverter]::ToString($hasher.ComputeHash($stream))).Replace('-', '')
            } finally {
                $stream.Dispose()
                $hasher.Dispose()
            }
            $expected = (Get-FileHash -LiteralPath (Join-Path $root $relative) -Algorithm SHA256).Hash
            if ($actual -ne $expected) { throw "$name differs from source license $relative" }
        }
        Write-Host "Verified complete, matching licenses in $name"
    } finally { $archive.Dispose() }
}
