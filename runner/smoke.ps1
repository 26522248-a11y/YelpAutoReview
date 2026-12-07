param(
  [Parameter(Mandatory=$true)][string]$PoolFile,
  [string]$Source = "",
  [int]$Rows = 6,
  [int]$MaxUnknown = 1,
  [switch]$Real
)

# Compatibility shim for the acceptance smoke test.
# Default is offline (--mock); -Real needs a live proxy and costs proxy bytes.
$ErrorActionPreference = "Continue"
$env:PROXIES_FILE = (Resolve-Path $PoolFile).Path
$argv = @((Join-Path $PSScriptRoot "run.js"), "smoke", "--rows", "$Rows")
if ($Source) { $argv += @("--source", $Source) }
if ($Real) { $argv += @("--real") }

& node @argv
exit $LASTEXITCODE
