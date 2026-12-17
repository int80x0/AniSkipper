param([string]$OutputDir = "dist")
& (Join-Path $PSScriptRoot "build-package.ps1") -Browser chrome -OutputDir $OutputDir
