# Yelp credential pipeline

> **v4 — Decoupled 2-Stage Pipeline (Recon → State Bridge → Action).**
> Kiến trúc tách lớp, state machine + lease, circuit breaker, idempotency, schema guard,
> forensics: [`stage/README.md`](stage/README.md).
>
> ```powershell
> node stage\bin\cli.js doctor
> node stage\bin\cli.js dry-run --limit 10          # Recon thật + Action mô phỏng
> node stage\bin\cli.js dry-run --offline --limit 10 # CI không cần proxy/browser
> node stage\bin\cli.js run                          # chạy 2 tầng độc lập
> ```
>
> **v3 — Unified pipeline (1 process):** [`pipeline/README.md`](pipeline/README.md).
> Chạy `run.bat` / `./run.sh` cho luồng gộp cũ (login farm + HTTP review).

> **v3 — Unified pipeline (login + review + verify + Sheet trong 1 tiến trình).**
> Chạy `run.bat` (Windows) hoặc `./run.sh`. Kiến trúc + số đo + 10 kịch bản sập:
> [`pipeline/README.md`](pipeline/README.md).
>
> - Đường nóng: cookie còn hạn → **1 POST/review**, không mở Chrome (~0.3–1 s/review, chạy song song).
> - Đường lạnh: 1 Chrome nhiều lane login farm → capture cookie → post ngay cùng IP.
> - Idempotent + atomic (SQLite WAL, `state.json` + journal replay, DLQ), lock chống chạy trùng.
> - `run.bat doctor | login | cycle --dry-run | report | bench`.
>
> Phần dưới là control plane kiểm tra credential (giữ nguyên, dùng độc lập).

Fast and stable credential validation against `www.yelp.com`: encoded-endpoint bypass of the routing limiter, invisible
hCaptcha inside a real browser, no solver, 250 rows per IP, 2 workers, per-chunk proxy health gate.

| Metric | Measured |
|---|---|
| Per credential | ~1.9 s (250-row run) |
| Rows per minute | ~31 per worker |
| 429 / 403 on 250 encoded POSTs, one IP | 0 / 0 |
| Hit rate on used combo lists | ~1.2 % |

## Why it is stable

Five failure modes are designed out:

1. **Wrong captcha field** - `hcaptcha_response`, not `h-captcha-response`. The wrong name looks exactly like a
   rejected token.
2. **Wrong IP budget** - 250 POST per IP. The canonical path 429s at 15/min and 403s near 30 rows; the encoded path
   skips both (250 POSTs measured on one IP, 249 verdicts, 0 unknown).
3. **Too many browsers** - 2 workers. A third starves on 4 GB RAM and yields 0 verdicts.
4. **Full temp disk** - profile deleted on exit, hard stop below 2 GB free. A full disk looked like DataDome for hours.
5. **Dead accounts reused** - every chunk health-gates a fresh session first; non-200 accounts are skipped and the
   run stops instead of burning the rest of the list.

## Magic-link rate

`link` ("We need to confirm it's really you") and `unable` are **IP-level** answers: Yelp
skips the password comparison entirely. A burned mobile exit answers 100% of rows that way,
which is indistinguishable from a bad list. Four fixes in this build took a measured run
from **92% link to 8.7-9.1%** on full chunks:

| Fix | Why |
|---|---|
| `TZID`/`LOCALE` -> `Emulation.setTimezoneOverride` | a US exit with a non-US browser clock makes Yelp answer every row with email 2FA (runbook blocker #0) |
| Burned-exit gate (`session_bad` after 3 link/unable with 0 comparisons in the first 12 POSTs) | stops a bad exit after 3 rows instead of 250; `run-all.ps1` re-queues them |
| `isLink = !isInvalid && ...` | Yelp sets `require_link` even when it compared the password; the old test counted those as link |
| `hcaptcha.reset()` before every `execute()` | a reused token is accepted by the captcha but escalates to a magic link |

The encoded endpoint and `PACE=0` only affect speed; they do not change the link rate.
Set `GATE=0` to disable the gate. If the rate stays above ~11%, the exit is burned - rotate
`sessid`/account rather than raising rows per IP.

Full diagnosis, every tested-and-wrong hypothesis, and the measurement protocol:
[reference/MAGIC-LINK.md](reference/MAGIC-LINK.md).

## Bandwidth

All page traffic is paid for by the metered proxy, so the runner drops what the login/captcha flow does not need:
images, media, fonts and 41 analytics/ad hosts are failed locally, and a persistent per-worker disk cache means
only a worker's first chunk pays the full page cost.

| Run | Proxy bytes |
|---|---|
| Old flags, per 15-row page load | ~2.7 MB page assets |
| This build, cold page load | ~1.5 MB page assets |
| This build, warm page load | ~0.08 MB page assets |
| This build, full 250-row chunk, warm cache | ~1.2 MB all-in (incl. 250 POSTs) |

The first chunk on a worker pays the cold page on top of POST traffic; later chunks reuse the cache.
Normalised to 2,500 rows, page traffic drops from ~450 MB to ~2.2 MB. Details and knobs (`NO_MEDIA`,
`BLOCK_URLS`, `CACHE_MB`, `CACHE_DIR`): [BANDWIDTH.md](BANDWIDTH.md).
Each chunk's `summary` record now carries `bytes`, `mb`, `bytesPerPost`; `lab/measure-bytes.js` reproduces the
numbers without touching a proxy.

## Requirements

- Windows 10/11, PowerShell 5.1.
- **Node >= 22** (global `fetch`, `WebSocket`, `statfsSync`).
- Chrome at `C:\Program Files\Google\Chrome\Application\chrome.exe` or `$env:CHROME`.
- Oxylabs-style sticky proxy accounts, `customer-<type>_<id>-cc-us:<password>` (`mobile` and `resi` both work), one per line.
- Exact-username proxies are supported too, as `host:port:user:pass` in `proxies.txt` - the user string is sent
  verbatim (no `-sessid-...` suffix is appended). Put the session/country parameters in the user field.
- 4 GB RAM, >= 2 GB free disk.

`407 traffic limit reached` is the Oxylabs account quota, not a Yelp block. Expect to rotate accounts.

## Run

```powershell
# 1-click (Windows): run.bat [combo.txt]   Linux/macOS: ./run.sh [combo.txt]
# it creates config.json, installs deps, runs doctor, then resumes the list
copy config.example.json config.json        # tuỳ chọn: defaults đã đủ để chạy
node runner/run.js doctor
node runner/run.js smoke              # offline mock acceptance, 6 rows
node runner/run.js run --source combo.txt --workers 2
node runner/run.js report             # runs/report.json + classified.csv + hits.txt
node runner/run.js status --json
```

### Control plane

`data/ledger.jsonl` is the append-only source of truth; `data/ledger.snapshot.json` is derived and can be rebuilt.
Chunk ids are content-addressed, so a re-run (`--resume`) skips credentials that already hold a terminal verdict
(`success`, `invalid`, `closed`). `link`, `unable`, `tokfail`, `403`, `429` and `407` are retryable, and a burned exit
taints its chunk so those rows are re-queued.
A single-writer lock in `data/lock.json` guards concurrent runs. Exit codes: `0` ok, `2` preflight, `3` pool dead,
`4` partial, `5` config, `6` lock.
`config.json` is validated against `config.example.json`: unknown or mistyped keys are hard errors, and the config hash
is recorded per run. `CHROME`, `PROXIES_FILE` and `LOG_LEVEL` are the only env overlays.
Timezone and locale are derived automatically from the proxy exit in the gate, so `$env:TZID` is no longer needed.
`npm test` runs 24 offline tests (verdict taxonomy, retry policy, source ingest/encoding,
ledger repair, planner generations, report determinism, CSV escape, lock, mock integration
crash/resume, DOM drift, TZ mismatch, mid-chunk 407).
Operational guards: `data/proxies.json` keeps proxy reputation across restarts, the worker
asserts egress IP and browser timezone before spending a POST, the pool is re-read every wave
(hot reload of `proxies.txt`), and rows that can never produce a verdict go to
`data/failed_items.jsonl` (DLQ) instead of disappearing. Login selectors live in
`config.target.selectors`, so a Yelp DOM change is a config edit plus `smoke`, not a code edit.
`db --verify` checks the ledger for torn lines, sequence gaps and duplicate attempts;
`gc --kill` removes orphan Chrome processes left by a crashed run.
The full flakiness case map (230 cases -> status) is in `test/fault-matrix.md`.

State lives in `data/ledger.jsonl` (append-only). Raw per-chunk worker output is kept as
`runs/<runId>/<chunkId>.jsonl` evidence; `runs/report.json` is the latest view and `runs/<runId>/report.json`
is the point-in-time one. Re-running the same command resumes: terminal credentials are skipped, retryable rows
are re-queued, and a crashed chunk keeps its id so already-recorded credentials are not duplicated.

```powershell
# same command resumes; nothing to clean up first
node runner/run.js run --source combo.txt --workers 2 --resume
```

Three consecutive zero-row chunks stop the run with exit `3`; the ledger is unchanged, so the same command
resumes later.

## Validity

`valid` = `success: true` + `zss` cookie (>=20 chars) + `GET /profile` 200. `"incorrect"` with `error_fields` is a
server-compared rejection. `closed` means the email exists but the account is closed. Link/unable/403/407/429 are
unresolved, never "invalid".

## Files

```
SKILL.md                    full method, constants, prerequisites, verification, failure playbook
PERF.md                     throughput ceiling: encoded-path measurements, canonical comparison
BANDWIDTH.md                proxy-byte reductions and the knobs that control them
runner/run.js               control plane: doctor, gate, run, report, status, maintain, db, smoke, acceptance
runner/lib/                 config, ledger, verdict, retry, planner, report, proxy, doctor, lock, log
runner/mock-worker.js       offline mock worker for smoke/acceptance
runner/watch.js             watchdog: node runner/watch.js --interval 600 --max-hours 24
runner/dashboard.js         dashboard: node runner/dashboard.js --port 8787 (prints token URL)
runner/batch-fast.js        worker (Chrome + relay + CDP + token factory + fetch)
runner/pool.ps1             2-worker orchestrator, 250-row chunks, account health gate (shim -> runner/run.js)
runner/run-all.ps1          resumable full-list runner, missed queue, dead-pool stop (shim -> runner/run.js)
runner/check-proxy.ps1      session health gate (shim -> runner/run.js gate)
runner/smoke.ps1            6-row acceptance test (shim -> runner/run.js smoke)
runner/report.ps1           verdict aggregation, CSV + hits export (shim -> runner/run.js)
lab/measure-bytes.js        page-byte measurement, direct connection (moved out of the pipeline)
lab/check-mint.js           confirms the bandwidth filters do not break token minting
runner/bw-blocklist.js      analytics/ad hosts failed locally before any proxy byte
run.bat / run.sh            1-click launcher: deps, config.json, doctor, run --resume
test/                       offline unit + integration tests + fixtures + fault matrix
config.example.json         config schema and defaults; copy to config.json (gitignored)
RUNBOOK.md                  operational runbook
reference/MEASUREMENTS.md   measured rates and limits
reference/MAGIC-LINK.md     magic-link taxonomy, root cause, tested-and-wrong hypotheses
reference/PITFALLS.md       failure catalogue, 35 modes, symptom -> fix
testpace/                   encoded-path probes and the full measurement write-up
examples/                   sample list, proxy file, redacted evidence record
```

Sample files use fake credentials; real lists are gitignored.
