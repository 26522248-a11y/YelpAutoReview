# Yelp Agent (recon + action)

Agent-native pipeline đăng review Yelp có kiểm soát: **Recon** xác thực phiên/target, **Action** mở Chrome thật để đăng, **Observer** đo sống sót hậu kiểm. Trạng thái nằm trong một SQLite WAL duy nhất; CLI trả đúng 1 JSON/lệnh và exit code 0/1/2/3/4.

## Yêu cầu

- Node.js >= 22.5 < 26
- Chrome cài sẵn (agent tự spawn, profile riêng từng tài khoản)
- `config.yaml` ở root; secret/proxy nằm ngoài cây git

## Cấu trúc

```
agent/
  bin/            cli.js (entrypoint duy nhất), daemon.js, soak.js, alert.js
  src/cli/        parse args, commands, context, output
  src/engines/    recon.js, action.js, observer.js, orchestrator.js, daemonEngine.js
  src/state/      bridge.js (SQLite), session.js, proxies.js, seed.js, identity.js
  src/adapters/   yelp.js (wire format + browser flow)
  src/browser/    loginfarm.js, http.js, cookies.js, tunnel/ (CDP, login, proxy tunnel)
  src/core/       config, errors, forensics, geo, log, lock, schema, util
  test/           agent.test.js (offline, không mạng/không Chrome thật)
config.yaml       cấu hình duy nhất (strict schema)
_local/           dữ liệu/proxy/archive (gitignored, không commit)
```

## Lệnh chuẩn

```powershell
node agent/bin/cli.js status --json                 # read-only
node agent/bin/cli.js seed --accounts ... --targets ... --limit 10 --json
node agent/bin/cli.js run --limit 1 --dry-run --json   # plan-only: không Chrome, không mutation
node agent/bin/cli.js run --limit 1 --reset-breaker --json
node agent/bin/cli.js observe --verify --json       # đọc cohort due, ẩn danh
node agent/bin/cli.js observe --enrich --alias <alias> --json
node agent/bin/cli.js retry-dead --state QUARANTINE --id <id> --json
node agent/bin/cli.js doctor --probe --json
node agent/bin/cli.js pause --reason "..." / resume
node agent/bin/daemon.js                            # worker 24/7 (service manager bọc ngoài)
```

`run` chạy cả hai tầng trong một process (2 loop song song, gặp nhau qua SQLite). `recon` / `act` chạy riêng từng tầng. Mặc định mọi lệnh có `--limit`; `--all` phải chỉ định rõ.

## Dữ liệu & secret

- `agent/data/bridge.db` — nguồn sự thật (items/accounts/targets/events/runs/observer_checks).
- `agent/data/logs/` — JSONL đã redact; `agent/data/debug_snapshots/` — outline drift.
- `_local/pools/proxies.txt`, `_local/pools/observers.txt` — pool đăng bài và pool observer (phải khác ASN).
- `_local/archive/` — dữ liệu lịch sử đã đóng băng (autoreview data, stage data, file kết quả cũ).

Không commit `agent/data/`, `_local/`, cookie/token, hay bất kỳ file proxy nào.

## Test

```powershell
npm test          # = node --test agent/test/agent.test.js (offline)
```

## Lịch sử

Bốn thế hệ code cũ (`runner/`, `pipeline/`, `stage/`, `autoreview/`) đã được xoá khỏi cây làm việc. Toàn bộ lịch sử còn trong Git:

```
git show archive/pre-cleanup-c1b0dec:<path>
```

Tag `archive/pre-cleanup-c1b0dec` là snapshot ngay trước khi tối giản cấu trúc.
