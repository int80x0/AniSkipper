param([switch]$FirefoxLint)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$version = (Get-Content (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json).version
$dist = Join-Path $PSScriptRoot 'dist'
$firefox = Join-Path $dist "AniSkipper-firefox-$version.xpi"
$chrome = Join-Path $dist "AniSkipper-chrome-$version.zip"
$expected = @(
  'manifest.json','_locales/de/messages.json','_locales/en/messages.json',
  'background/background.js','background/site-access.js','background/service-worker.js','content/content-script.js',
  'icons/icon-16.png','icons/icon-32.png','icons/icon-48.png','icons/icon-96.png','icons/icon-128.png',
  'popup/popup.css','popup/popup.html','popup/popup.js'
)
function Read-Entry($entry) {
  $reader = [IO.StreamReader]::new($entry.Open())
  try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}
function Assert-Test([bool]$condition,[string]$message) {
  if (!$condition) { throw $message }
}
foreach ($file in @($firefox, $chrome)) {
  $isChrome = $file -eq $chrome
  $archive = [IO.Compression.ZipFile]::OpenRead($file)
  try {
    $manifestEntry = $archive.GetEntry('manifest.json')
    Assert-Test ($null -ne $manifestEntry) 'Missing manifest at archive root'
    $source = Read-Entry $manifestEntry
    $manifest = $source | ConvertFrom-Json
    $entries = @($archive.Entries | ForEach-Object FullName)
    Assert-Test ($entries.Count -eq $expected.Count -and ! (Compare-Object $entries $expected -CaseSensitive)) 'Unexpected file layout in archive'
    Assert-Test ($manifest.manifest_version -eq 3 -and $manifest.version -eq $version) 'Invalid manifest version'
    Assert-Test ($manifest.action.default_popup -eq 'popup/popup.html') 'Invalid popup entry point'
    foreach ($permission in @('activeTab','scripting','storage','webNavigation')) {
      Assert-Test ($manifest.permissions -ccontains $permission) "Missing required API permission: $permission"
    }
    Assert-Test ($manifest.permissions.Count -eq 4) 'Unexpected required API permissions'
    Assert-Test ($manifest.optional_host_permissions.Count -eq 2 -and
      $manifest.optional_host_permissions -ccontains 'http://*/*' -and
      $manifest.optional_host_permissions -ccontains 'https://*/*') 'Unexpected optional host patterns'
    foreach ($key in @('host_permissions', 'content_scripts')) {
      Assert-Test ($null -eq $manifest.PSObject.Properties[$key]) "Install-time host access via $key"
    }
    if ($isChrome) {
      Assert-Test ($manifest.background.service_worker -eq 'background/service-worker.js' -and
        $null -eq $manifest.PSObject.Properties['browser_specific_settings']) 'Invalid Chrome background or Firefox-only keys'
    } else {
      Assert-Test ($manifest.background.scripts -contains 'background/site-access.js') 'Missing Firefox site access script'
      Assert-Test ($manifest.browser_specific_settings.gecko.data_collection_permissions.required -contains 'none') 'Missing Firefox privacy declaration'
    }
    $en = (Read-Entry $archive.GetEntry('_locales/en/messages.json')) | ConvertFrom-Json
    $de = (Read-Entry $archive.GetEntry('_locales/de/messages.json')) | ConvertFrom-Json
    Assert-Test (! (Compare-Object $en.PSObject.Properties.Name $de.PSObject.Properties.Name -CaseSensitive)) 'EN/DE locale keys differ'
    foreach ($literal in @($manifest.name, $manifest.description, $manifest.action.default_title)) {
      Assert-Test ($literal -match '^__MSG_(.+)__$' -and $null -ne $en.PSObject.Properties[$Matches[1]]) "Missing localized text: $literal"
    }
    Write-Output "Validated: $file"
  } finally { $archive.Dispose() }
}
if ($FirefoxLint) {
  $lintRoot = Join-Path ([IO.Path]::GetTempPath()) ('aniskipper-lint-' + [Guid]::NewGuid().ToString('N'))
  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  $lintRoot = [IO.Path]::GetFullPath($lintRoot)
  if (![string]::Equals([IO.Path]::GetDirectoryName($lintRoot).TrimEnd([IO.Path]::DirectorySeparatorChar), $tempRoot.TrimEnd([IO.Path]::DirectorySeparatorChar), [StringComparison]::OrdinalIgnoreCase) -or
      [IO.Path]::GetFileName($lintRoot) -notmatch '^aniskipper-lint-[0-9a-f]{32}$') { throw 'Unexpected scratch path' }
  try {
    [IO.Compression.ZipFile]::ExtractToDirectory($firefox, $lintRoot)
    & npx --yes web-ext@10.10.0 lint --source-dir $lintRoot --warnings-as-errors
    if ($LASTEXITCODE -ne 0) { throw 'Firefox package did not pass web-ext lint.' }
  } finally {
    if (Test-Path -LiteralPath $lintRoot) { Remove-Item -LiteralPath $lintRoot -Recurse -Force }
  }
}
