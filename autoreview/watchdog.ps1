$root = 'C:\Users\Administrator\YelpAutoReview'
$lock = Join-Path $root 'data\lock'
$hb = Join-Path $root 'data\heartbeat'
if (Test-Path $lock) { exit 0 }
$age = 999
if (Test-Path $hb) { $age = ((Get-Date) - (Get-Item $hb).LastWriteTime).TotalMinutes }
if ($age -gt 35) {
  schtasks /run /tn 'YelpAutoReviewCycle' 2>&1 | Out-Null
  Add-Content (Join-Path $root 'data\task.log') "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] watchdog restart (last heartbeat ${age}m)"
}
