# Fault matrix

Map of the 230 flakiness cases discussed in the session to what the code now does.
Legend: **fixed** = code change + test; **guarded** = code detects and degrades safely;
**ops** = environment/procedure, documented in RUNBOOK; **open** = known gap.

## 1. Zombie process & resource locks

| Cases | Status | Where |
|---|---|---|
| worker keeps running after orchestrator SIGKILL | fixed | `batch-fast.js` parent watchdog (`process.kill(ppid,0)`, 5 s) |
| kill whole Chrome tree, not just the parent | fixed | `killTree` (taskkill /T), `killChrome` (Windows) |
| orphan Chrome after taskkill (crashpad) | guarded | `gc` + `--disable-crash-reporter` note in RUNBOOK |
| port reuse / `EADDRINUSE` | fixed | `data/ports.json` + `pidAlive` + random pair fallback |
| stale lock after crash | fixed | `lock.status` stale takeover, `gc`, `--force-unlock` |
| PID reuse accepting a foreign lock | guarded | `pidAlive(pid, startedAt)` (Linux start-time check, TTL on Windows) |
| profile left behind on exit | fixed | worker `finally` + `gc` (>15 min untouched `cdp-*`) |
| disk filled by orphan profiles | fixed | `maintain` + `gc` + disk gate at wave start |

## 2. Corrupted state

| Cases | Status | Where |
|---|---|---|
| torn JSONL line swallowed by next append | fixed | `ensureTrailingNewline` before every append |
| partially written event | fixed | `readJsonlEx` skips + quarantines to `ledger.bad.jsonl` |
| ledger auto-repair on open | fixed | `Ledger.repair()` + `repair` field in `db` |
| lost/duplicated events after crash | fixed | `seq` monotonic, `db --verify` (gaps, back-steps, duplicate attempt keys) |
| half-written `state`/`report` | fixed | `atomicWrite` (temp + rename) everywhere |
| ledger growth | guarded | `db --verify`, `maintain`, `retention` |
| report built from unknown ledger | guarded | report carries `hash`, `counts`, source sha in run.json |

## 3. Session / cookie / token expiry

| Cases | Status | Where |
|---|---|---|
| gate session != worker session (different IP) | fixed | `SESSID`/`PU_SUFFIX`/`SESSION_STARTED_AT` passed to worker |
| egress IP differs from gate IP | fixed | worker `ip` event + `EXPECT_IP` assert (row 0 and 50%) |
| sticky TTL shorter than chunk | fixed | `SESSION_DEADLINE` check before every POST (`session_ttl`) |
| stale token accepted by widget, rejected by server | fixed | `tokMs > 90 s` and `len < 20` → `tokfail`, no POST |
| cookie jar captured after expiry | guarded | `zssLen` + `/profile` check, 204-with-cookie success |
| logout leaves SPA logged in | fixed | fetch `/logout` + storage clear + delete `zss` + fresh tab |

## 4. Schema / DOM drift

| Cases | Status | Where |
|---|---|---|
| login form selector changed | fixed | `hydrate` returns `{ok, detail}`; `DOM_DRIFT` verdict; worker abort |
| body JSON shape changed | fixed | `bodyShape()` per attempt, `schema-drift` warning |
| `errors` changes array→string/object | fixed | `normalizeErrors()` (was `.join` crash) |
| `error_fields` casing | fixed | `fieldList()` lowercases |
| HTML entities in messages | fixed | `decodeEntities()` |
| localized / maintenance pages | fixed | `MAINTENANCE`, `CAPTCHA`, `LOCKED`, `RATE_LIMITED` codes |
| selector contract per deploy | open | selectors still hardcoded in `batch-fast.js`; planned config |
| online canary | guarded | `smoke --real` (needs proxy quota) |

## 5. One bad row

| Cases | Status | Where |
|---|---|---|
| password trimmed by worker | fixed | worker keeps bytes after first `:` |
| trailing spaces / `#` / `+` / `=` | fixed | `URLSearchParams`, no trim |
| no colon / no `@` / empty pass | fixed | ingest reasons + `bad` list, never silent |
| email > 254, pass > 512 | fixed | reject at ingest with reason |
| NUL / control chars | fixed | reject; `credId` separator safe |
| UTF-16 / CP1252 / lone CR | fixed | `decode()`, `/\r\n|\r|\n/` |
| mixed encodings, mid-file BOM | guarded | per-line BOM strip, `nonAscii`/`mixed` stats |
| duplicate pair across two files | fixed | `credId` is pair-based, not file-based |
| oversized response body | fixed | `MAX_BODY` cap |
| one row throwing | guarded | worker `uncaughtException` → `abort crash`; per-row try next |

## 6. Libraries / encoding / timezone

| Cases | Status | Where |
|---|---|---|
| Node version drift | guarded | `engines >=22.5 <25`, `.nvmrc`, doctor |
| Chrome major drift | guarded | `chrome.allowedMajor` + doctor fail |
| wrong browser clock | fixed | `EXPECT_TZ` assert → `tz_mismatch`, 0 POST |
| geo→TZ mapping gaps | guarded | `tzSource`, country/region map, config override |
| clock jump / sleep | guarded | monotonic `Date.now` deadline + `session_ttl` |
| console codepage | ops | logs are ASCII keys; RUNBOOK `chcp 65001` |

## 7. Memory

| Cases | Status | Where |
|---|---|---|
| ledger index growth | guarded | per-cred summary + `byCredKeys` (no O(n²) taint) |
| report rebuild cost | guarded | cached per run, `status` counts only |
| WS listener/pend leak | fixed | `ev`/`send` timeouts clear timers and `pend` |
| worker arrays | fixed | capped by chunk budget |
| RSS alert | open | planned `slo.maxRssMB` |
| ledger rotation | open | planned monthly segments |

## 8. Proxy / IP lifecycle

| Cases | Status | Where |
|---|---|---|
| quarantine lost on restart | fixed | `data/proxies.json` (`ProxyState`) |
| account picked by index (same dead first) | fixed | score: fails → lastOk → id |
| two chunks share one account in a wave | fixed | wave `used` set |
| 403/407 mid-chunk | fixed | worker stops, `chunkOutcome` quarantines/retires |
| 407 quota per account | fixed | `state=quota`, 24 h retire |
| 429 at proxy | fixed | `BUSY` state, not DEAD |
| sticky IP rotated mid-chunk | fixed | egress IP probe at 50% → `session_mismatch`, stop |
| GET clean but POST burned | guarded | first rows act as canary (`session_bad`) |
| IPv6/region mapping | guarded | geo logged; retire policy is manual |
| shared account across machines | open | account lease file planned |

## 9. Orchestration / CLI / report

| Cases | Status | Where |
|---|---|---|
| unknown flag silently ignored | fixed | `checkArgs` → exit 5 |
| `--chunk 0`, `--workers 0` | fixed | validated 1..5000 / 1..8 |
| `--take` runs a full chunk | fixed | exact row trim with derived chunk id |
| `--from` beyond EOF | fixed | exit 5 |
| run dir collision (same second) | fixed | random suffix + exclusive `mkdir` |
| stale `running` runs after crash | fixed | `run.reap` on start |
| report written during a run | fixed | lock check, `--force` to override |
| cost guard placeholder price | fixed | `slo.usdPerGB` |
| dead-wave detection per chunk | fixed | consecutive waves with 0 rows |
| CSV formula injection | fixed | quote-prefix `= + - @` |
| `report` overwrites latest view | guarded | lock + editable temp |
| two sources, same pair | fixed | global pair credId |
| retry budget burned by tainted attempts | fixed | `realAttempts` only |

## 10. Ops-only (documented in RUNBOOK)

Interactive desktop / Session 0, RDP disconnect, Defender real-time scan, pagefile
exhaustion, OneDrive-synced `runs/`, Task Scheduler retrigger on exit 4, proxy account
quota top-up, provider peak-hour exhaustion, Windows Update reboot (use `watch.js`).

## Open backlog (explicit)

1. Ledger rotation into monthly segments; `report` streaming for >100k creds.
2. Account lease file for multi-machine pools.
3. Per-session link-rate metric on the dashboard.
4. `slo.maxRssMB` guard.
5. Remote control commands (/status, /pause) — alert webhook intentionally not implemented.
