# agent/ — pipeline 2 tầng, agent-native

Đọc `../AGENTS.md` (luật vận hành) và `../ARCHITECTURE.md` (sơ đồ + state table) trước.

## Cây module

```
agent/
  bin/
    cli.js                 entry CLI (parse → context → command → exit)
    daemon.js              long-lived daemon 24/7
    watchdog.js            watchdog ngoài process
  src/
    cli/
      args.js              parser strict, spec từng command, không prompt
      commands.js          status/inspect/seed/recon/act/run/retry-dead/clean/sweep/doctor/snapshot/pause/resume
      context.js           bootstrap, lock, hard timeout, error → exit code
      output.js            envelope JSON 1 dòng, human view, next[]
    core/
      config.js            config.yaml → object + validate + paths
      errors.js             taxonomy + semantic exit + decideExit
      schema.js             contract recon/create/verify
      util.js               timeout, semaphore, rate limit, atomic write, ids
      redact.js             deep redaction + HTML outline + shape
      log.js                JSONL logger rotate, mask
      forensics.js          latest_drift.html/json (async, CPU offload)
      cpu.js / cpu-worker.js  worker_threads cho payload lớn
      breaker.js            circuit breaker
      cleanup.js            registry tài nguyên, force exit
      lock.js               single-writer lock, stale detection
    state/
      bridge.js             SQLite WAL: items/accounts/targets/events/runs
      session.js            SessionContext (proxy+UA+cookie+TTL)
      proxies.js            parse/health/cooldown
      seed.js               nạp account/target → item idempotent
      legacy.js             đọc read-only state.db/YelpAutoReview
      proxiesApi.js         SocksNode API: balance + generate proxy khi pool thấp
    net/
      pool.js               HTTP/2 → fallback HTTP/1.1 keep-alive, CONNECT/SOCKS5
      fingerprint.js        Chrome TLS cipher/curve + H2 settings + header order
    adapters/
      yelp.js               wire format Yelp (resolve/profile/verify/create/login; http|browser)
      mock.js               offline + fault injection (drift/rate/proxy/timeout)
    engines/
      recon.js              producer
      action.js             consumer
      orchestrator.js       loop, budget nguyên tử, breaker, sweeper
    ops/
      daemon.js             long-lived lifecycle, telemetry, maintenance, control
      daemonEngine.js       continuous slot pool + adaptive concurrency (engines/)
      control.js            HTTP control plane 127.0.0.1:4789 + token
      outbox.js             async external-sync drainer
      notify.js             webhook/Telegram alert (dedupe)
      maintenance.js        log gzip/cap, backup prune
      watchdog.js           kill/restart theo heartbeat
      chrome.js             diệt Chrome mồ côi + dọn profile tạm
      util.js               spawn/capture/kill tree/JSONL
  test/
    agent.test.js           41 test offline (không mạng, không Chrome)
```

## Lệnh nhanh

```powershell
node agent/bin/cli.js status --json
node agent/bin/cli.js health --json
node agent/bin/daemon.js
node agent/bin/cli.js doctor --probe --json
node agent/bin/soak.js --json --hours 24
node agent/bin/cli.js seed --from-legacy --dry-run --json
node agent/bin/cli.js import-done --from-stage stage/data --all --json
node agent/bin/cli.js run --offline --limit 3 --dry-run --json
node agent/bin/cli.js clean --auto --json
node agent/bin/cli.js clean --vacuum --json
node agent/bin/cli.js proxies --action status --json
node agent/bin/cli.js proxies --action ensure --json
node agent/bin/alert.js
npm run test:agent
```

## Daemon (khuyến nghị 24/7)

```powershell
node agent/bin/daemon.js
node agent/bin/cli.js health --json
node agent/bin/cli.js status --json
node agent/bin/cli.js pause --reason "maintenance" --json
node agent/bin/cli.js resume --json
```

- Control port `127.0.0.1:4789` (config `daemon.port`), health/status/pause/resume/stop/reload.
- 1 SQLite WAL connection, continuous slot pool (2 stage), adaptive concurrency, outbox async, disk guard, telemetry 5 phút, weekly recycle.
- `cli.js` tự dùng control port nếu daemon sống; nếu tắt thì đọc SQLite như cũ.
- Cài service: `powershell -ExecutionPolicy Bypass -File agent/ops/install-service.ps1`.

## Fault injection (rehearse exit codes)

| Env | Kết quả |
|---|---|
| `AGENT_MOCK_DRIFT=1` | exit 3 + snapshot drift |
| `AGENT_MOCK_RATE=1` | exit 2 |
| `AGENT_MOCK_PROXY_DEAD=1` | exit 4 |
| `AGENT_MOCK_SESSION_EXPIRED=1` | session hết hạn → item về `NEW` |
| `AGENT_MOCK_NEEDS_EMAIL=1` | `QUARANTINE` code `NEEDS_EMAIL` |
| `AGENT_MOCK_DELAY_MS=5000` | test hard timeout |
| `AGENT_OFFLINE=1` | ép mock adapter cho mọi lệnh |

## Ghi chú thiết kế

- `--limit` mặc định 10. Budget dùng reservation nên 2 action worker không thể vượt.
- `--dry-run` chỉ mô phỏng Action; Recon vẫn thật (trừ `--offline`).
- `status` không cần lock; mọi lệnh ghi đều lock.
- `clean --dry-run` chỉ checkpoint WAL (dùng lúc shutdown).
- `clean --auto` archive item cũ ra CSV + vacuum.
- Không có `console.log` trong command: stdout chỉ dành cho envelope.
