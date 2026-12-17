param(
  [Parameter(Mandatory)][ValidateSet("firefox", "chrome")][string]$Browser,
  [string]$OutputDir = "dist"
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
$version = [string]$manifest.version
if ($version -notmatch '^(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){1,3}$' -or
    @($version.Split('.') | Where-Object { [int]$_ -gt 65535 }).Count -gt 0 -or
    $version -notmatch '[1-9]') { throw "Invalid extension version: $version" }

if ($Browser -eq 'chrome') {
  $manifest.PSObject.Properties.Remove('browser_specific_settings')
  $manifest.background = [ordered]@{ service_worker = 'background/service-worker.js' }
  $extension = 'zip'
} else {
  $extension = 'xpi'
}
$outputRoot = if ([IO.Path]::IsPathRooted($OutputDir)) { $OutputDir } else { Join-Path $PSScriptRoot $OutputDir }
$outputRoot = [IO.Path]::GetFullPath($outputRoot)
[void][IO.Directory]::CreateDirectory($outputRoot)
$destination = Join-Path $outputRoot "AniSkipper-$Browser-$version.$extension"
$temporary = Join-Path $outputRoot ('.aniskipper-' + [Guid]::NewGuid().ToString('N') + '.tmp')
$paths = @(
  '_locales/de/messages.json', '_locales/en/messages.json',
  'background/background.js', 'background/site-access.js', 'background/service-worker.js', 'content/content-script.js',
  'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-96.png', 'icons/icon-128.png',
  'popup/popup.css', 'popup/popup.html', 'popup/popup.js'
)
try {
  $archive = [IO.Compression.ZipFile]::Open($temporary, [IO.Compression.ZipArchiveMode]::Create)
  try {
    $timestamp = [DateTimeOffset]::Parse('2000-01-01T00:00:00+00:00')
    $entry = $archive.CreateEntry('manifest.json', [IO.Compression.CompressionLevel]::Optimal)
    $entry.LastWriteTime = $timestamp
    $writer = [IO.StreamWriter]::new($entry.Open(), [Text.UTF8Encoding]::new($false))
    try { $writer.WriteLine(($manifest | ConvertTo-Json -Depth 30)) } finally { $writer.Dispose() }
    foreach ($path in $paths) {
      $entry = $archive.CreateEntry($path, [IO.Compression.CompressionLevel]::Optimal)
      $entry.LastWriteTime = $timestamp
      $source = [IO.File]::OpenRead((Join-Path $PSScriptRoot $path))
      try {
        $target = $entry.Open()
        try { $source.CopyTo($target) } finally { $target.Dispose() }
      } finally { $source.Dispose() }
    }
  } finally { $archive.Dispose() }
  Move-Item -LiteralPath $temporary -Destination $destination -Force
  Write-Output $destination
} finally {
  if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
}
