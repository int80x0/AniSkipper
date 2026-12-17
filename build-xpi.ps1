param([string]$OutputDir = "dist")
& (Join-Path $PSScriptRoot "build-package.ps1") -Browser firefox -OutputDir $OutputDir
