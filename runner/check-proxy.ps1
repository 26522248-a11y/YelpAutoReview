param(
  [string[]]$Accounts = @(),
  [string]$ProxyHost = "",
  [int]$ProxyPort = 0
)

# Compatibility shim around `node runner/run.js gate`.
# The gate now lives in Node (CONNECT + TLS, no curl dependency) and records
# country/timezone so the browser clock can be derived automatically.
$ErrorActionPreference = "Continue"
if ($Accounts.Count -gt 0) {
  $tmp = Join-Path $env:TEMP ("proxies-" + [guid]::NewGuid().ToString("n") + ".txt")
  $Accounts | Set-Content -Path $tmp -Encoding ascii
  $env:PROXIES_FILE = $tmp
}
& node (Join-Path $PSScriptRoot "run.js") gate
exit $LASTEXITCODE
