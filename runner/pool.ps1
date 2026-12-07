param(
  [Parameter(Mandatory=$true)][string]$Source,
  [Parameter(Mandatory=$true)][string]$PoolFile,
  [int]$Skip = 0,
  [int]$Take = 150,
  [int]$Chunk = 250,
  [int]$Workers = 2,
  [int]$Pace = 0,
  [int]$MaxAccountTries = 6,
  [string]$ProxyHost = "",
  [int]$ProxyPort = 0,
  [string]$OutDir = ""
)

# Compatibility shim: one wave of work through the new orchestrator.
# Per-chunk account health gate, quarantine and resume now live in runner/run.js.
$ErrorActionPreference = "Continue"
$env:PROXIES_FILE = (Resolve-Path $PoolFile).Path

$argv = @((Join-Path $PSScriptRoot "run.js"), "run", "--source", $Source, "--take", "$Take", "--from", "$Skip", "--chunk", "$Chunk", "--workers", "$Workers", "--pace", "$Pace", "--resume")
if ($OutDir) { $argv += @("--runs", $OutDir) }

& node @argv
exit $LASTEXITCODE
