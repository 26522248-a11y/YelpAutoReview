param(
  [Parameter(Mandatory=$true)][string]$RunDir,
  [string]$OutCsv = "",
  [string]$HitsFile = ""
)

# Compatibility shim. The report is now rebuilt from the ledger, so it is
# deterministic and does not depend on which run directories still exist.
$ErrorActionPreference = "Continue"
$argv = @((Join-Path $PSScriptRoot "run.js"), "report", "--out", $RunDir)
if ($OutCsv) { $argv += @("--csv", $OutCsv) }
if ($HitsFile) { $argv += @("--hits", $HitsFile) }

& node @argv
exit $LASTEXITCODE
