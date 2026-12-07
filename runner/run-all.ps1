param(
  [Parameter(Mandatory=$false)][string]$Source = "combo.txt",
  [Parameter(Mandatory=$false)][string]$PoolFile = "proxies.txt",
  [Alias('Skip')][int]$StartAt = 0,
  [int]$Take = 150,
  [int]$Chunk = 250,
  [int]$Workers = 2,
  [int]$Pace = 0,
  [string]$Root = ""
)

# Thin compatibility shim. All state now lives in the ledger (data/ledger.jsonl);
# the old state.txt / missed.txt / progress.jsonl are gone.
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root "node_modules")) -and -not (Test-Path (Join-Path $root "package.json"))) {
  throw "run this from the repository (package.json not found at $root)"
}
$env:PROXIES_FILE = (Resolve-Path $PoolFile).Path
if ($Root) { $env:YELP_RUNS = $Root }

$argv = @((Join-Path $PSScriptRoot "run.js"), "run", "--source", $Source, "--take", "$Take", "--from", "$StartAt", "--chunk", "$Chunk", "--workers", "$Workers", "--pace", "$Pace", "--resume")
if ($Root) { $argv += @("--runs", $Root) }

& node @argv
exit $LASTEXITCODE
