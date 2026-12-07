param(
  [Parameter(Mandatory=$true)][string]$Source,
  [Parameter(Mandatory=$true)][string]$PoolFile,
  [int]$Target = 11,
  [int]$MaxRounds = 10,
  [int]$Chunk = 28,
  [int]$Workers = 3,
  [int]$Pace = 12,
  [string]$OutDir = ".\runs\linkloop",
  [string]$RunnerRepo = "C:\Users\Administrator\yelp-auth-runbook",
  [string]$TzId = "America/Chicago",
  [string]$Locale = "en-US"
)

# Fix-test loop for the Yelp magic-link rate.
# Root cause (yelp-auth-runbook docs/02-BLOCKERS.md #0/#1): magic-link and "unable" are
# IP-level signals. A burned exit answers every row with 2FA; the fix is (a) browser clock
# matched to the exit country, (b) 28-row chunks, (c) a 2-bad-row gate that kills the
# session instead of burning the whole chunk, (d) re-queue unresolved rows.
#
# This wrapper measures link rate per round over POSTs, feeds only pending rows, and stops
# with PASS when the rate is inside 0..Target%.

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path

$runPool = Join-Path $RunnerRepo "runner\run-pool.ps1"
if (-not (Test-Path $runPool)) { throw "run-pool.ps1 not found at $runPool" }

$srcLines = @(Get-Content $Source | Where-Object { $_ -match ':' -and $_.Trim() -ne '' })
$terminal = @{}   # email -> verdict (success / validated / closed)
$rounds = @()

function Read-Jsonl($dir) {
  $rows = @(); $events = @()
  Get-ChildItem $dir -Filter *.jsonl -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.Name -like 'master-*') { return }
    foreach ($line in (Get-Content $_.FullName -ErrorAction SilentlyContinue)) {
      $o = $null; try { $o = $line | ConvertFrom-Json } catch { continue }
      if ($o.email) { $rows += $o } elseif ($o.event) { $events += $o }
    }
  }
  return @{ rows = $rows; events = $events }
}

for ($r = 1; $r -le $MaxRounds; $r++) {
  $pending = @($srcLines | Where-Object { -not $terminal.ContainsKey(($_.Split(':')[0]).ToLower()) })
  if ($pending.Count -eq 0) { Write-Output "all rows terminal"; break }

  $take = [Math]::Min($Chunk * $Workers, $pending.Count)
  $pendingFile = Join-Path $OutDir "pending_$r.txt"
  $pending | Select-Object -First $take | Set-Content -Encoding ascii $pendingFile
  $roundDir = Join-Path $OutDir ("round_{0:d2}" -f $r)
  New-Item -ItemType Directory -Force -Path $roundDir | Out-Null

  Write-Output ("round {0}: rows={1} chunk={2} workers={3}" -f $r, $take, $Chunk, $Workers)
  & $runPool -Source $pendingFile -PoolFile $PoolFile -Take $take -Chunk $Chunk `
    -MaxWorkers $Workers -MaxRetries 1 -Pace $Pace -OutDir $roundDir `
    -TzId $TzId -Locale $Locale | Out-Null

  $scan = Read-Jsonl $roundDir
  $posts = @($scan.rows).Count
  $link = @($scan.rows | Where-Object { $_.link -eq $true }).Count
  $val = @($scan.rows | Where-Object { $_.validated -eq $true }).Count
  $suc = @($scan.rows | Where-Object { $_.success -eq $true }).Count
  $closed = @($scan.rows | Where-Object { $_.closed -eq $true }).Count
  $unable = @($scan.rows | Where-Object { $_.unable -eq $true }).Count
  $fetchFail = @($scan.rows | Where-Object { $_.status -eq -1 }).Count
  $badSessions = @($scan.events | Where-Object { $_.event -eq 'session_bad' }).Count
  $ips = @($scan.events | Where-Object { $_.event -eq 'exitip' } | ForEach-Object { $_.ip }) -join ','
  $linkPct = if ($posts -gt 0) { [Math]::Round(100.0 * $link / $posts, 1) } else { 0 }

  foreach ($row in $scan.rows) {
    if ($row.success -or $row.validated -or $row.closed) { $terminal[$row.email.ToLower()] = $true }
  }
  $doneCount = $terminal.Count

  $rec = [pscustomobject]@{
    round = $r; rows = $posts; link = $link; linkPct = $linkPct
    validated = $val; success = $suc; closed = $closed; unable = $unable
    fetchFail = $fetchFail; badSessions = $badSessions; done = $doneCount
    pending = ($srcLines.Count - $doneCount); ips = $ips; time = (Get-Date).ToString("s")
  }
  $rounds += $rec
  $rec | ConvertTo-Json -Compress | Add-Content -Path (Join-Path $OutDir "rounds.jsonl") -Encoding UTF8
  Write-Output ("  posts={0} link={1} ({2}%) validated={3} success={4} closed={5} unable={6} fetchFail={7} badSessions={8} done={9}/{10}" -f `
    $posts, $link, $linkPct, $val, $suc, $closed, $unable, $fetchFail, $badSessions, $doneCount, $srcLines.Count)

  if ($doneCount -ge $srcLines.Count) { Write-Output "all rows terminal"; break }
}

$allPosts = ($rounds | Measure-Object -Property rows -Sum).Sum
$allLink = ($rounds | Measure-Object -Property link -Sum).Sum
$overall = if ($allPosts -gt 0) { [Math]::Round(100.0 * $allLink / $allPosts, 1) } else { 0 }
Write-Output ""
Write-Output ("SUMMARY posts={0} link={1} linkPct={2}% target<= {3}% -> {4}" -f `
  $allPosts, $allLink, $overall, $Target, $(if ($overall -le $Target) { "PASS" } else { "FAIL" }))
Write-Output ("done={0}/{1} rounds={2} out={3}" -f $terminal.Count, $srcLines.Count, $rounds.Count, $OutDir)
