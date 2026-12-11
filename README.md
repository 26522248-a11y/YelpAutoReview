# Yelp Agent v2 — single engine

Một engine duy nhất đăng review Yelp có kiểm soát: `ExecuteEngine` mở đúng một Chrome,
kiểm đăng nhập tại chỗ, guard reconcile, chạy journey thật rồi submit. `Runner` giữ lock,
recover item `RUNNING` sau crash và claim tuần tự. Observer đọc bucket ẩn danh theo cohort
1/3/7/30 ngày bằng pool proxy riêng.

- SQLite WAL chỉ còn 4 bảng lõi (`accounts`, `targets`, `items`, `observer_checks`) + `kv`.
- Log event/run là JSONL append-only, đã redact; không ghi log vào SQLite.
- CLI trả đúng 1 JSON/lệnh khi có `--json`; exit code 0/1/2/3/4.

## Yêu cầu

- Node.js >= 22.5 < 26
- Chrome cài sẵn (agent tự spawn, profile riêng từng tài khoản)
- `config.yaml` ở root; secret/proxy nằm ngoài cây git

## Cấu trúc

```
agent/
  bin/            cli.js (entrypoint duy nhất), daemon.js, soak.js, alert.js
  src/cli/        parse args, commands, context, output
  src/engines/    execute.js, runner.js, observer.js, daemonEngine.js
  src/state/      bridge.js (SQLite 4 bảng), proxies.js, seed.js, legacy.js, importDone.js
  src/adapters/   yelp.js (wire format + browser flow)
  src/browser/    loginfarm.js, http.js, cookies.js, tunnel/ (CDP, login, proxy tunnel)
  src/core/       config, errors, forensics, geo, log, logger, lock, schema, util
  src/ops/        hygiene.js (Chrome/cache/log), chrome, control, daemon, maintenance
  src/net/        pool.js (keep-alive H2/TLS), fingerprint, exitGeo, proxyUrl
  test/           agent.test.js (offline, không mạng/Chrome thật)
config.yaml       cấu hình duy nhất (strict schema)
_local/           dữ liệu/proxy/archive (gitignored, không commit)
```

## Lệnh chính

```powershell
node agent/bin/cli.js status --json
node agent/bin/cli.js backup --json
node agent/bin/cli.js doctor --probe --json

# 1 job
node agent/bin/cli.js post --alias <A> --rating 5 --text "<B>" --accounts inbox.txt --json
node agent/bin/cli.js post --alias <A> --rating 5 --text "<B>" --accounts inbox.txt --dry-run --json

# batch
node agent/bin/cli.js batch --accounts inbox.txt --targets maps.txt --limit 3 --json
node agent/bin/cli.js batch --accounts inbox.txt --targets maps.txt --limit 3 --dry-run --json

# queue thủ công
node agent/bin/cli.js seed --accounts inbox.txt --targets maps.txt --limit 10 --json
node agent/bin/cli.js run --limit 3 --json

# observer
node agent/bin/cli.js observe --enrich --alias <alias> --json
node agent/bin/cli.js observe --verify --limit 50 --json
node agent/bin/cli.js observe --report --json

node agent/bin/cli.js retry-dead --state DEAD --limit 3 --json
node agent/bin/cli.js pause --reason "..." --json
node agent/bin/cli.js resume --json
node agent/bin/daemon.js
```

`--dry-run` là plan-only: 0 Chrome, 0 mạng, 0 ghi DB, 0 lockfile. Mặc định mọi batch là
`--limit 10`; `--all` phải chỉ định rõ.

## Dữ liệu & secret

- `agent/data/bridge.db` — nguồn sự thật (4 bảng lõi + `kv`).
- `agent/data/logs/agent-YYYY-MM-DD.log` — log chẩn đoán.
- `agent/data/logs/events-YYYY-MM-DD.jsonl` — event/run append-only, đã redact.
- `agent/data/debug_snapshots/` — outline drift.
- `_local/pools/proxies.txt`, `_local/pools/observers.txt` — pool đăng bài và pool observer
  (phải khác ASN/gateway; trùng gateway hostname bị chặn trừ khi bật `observer.allowSharedGateway`).
- `_local/archive/` — dữ liệu lịch sử đã đóng băng.

Không commit `agent/data/`, `_local/`, cookie/token hoặc bất kỳ file proxy nào.

## Test

```powershell
npm test          # offline, DB tạm, mock adapter
```

## Lịch sử

Bản thế hệ cũ (`runner/`, `pipeline/`, `stage/`, `autoreview/`) đã được xoá khỏi cây làm việc.
Toàn bộ lịch sử còn trong Git:

```
git show archive/pre-cleanup-c1b0dec:<path>
```
