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
  src/adapters/   yelp.js (YelpAdapter), yelp/gql.js (wire format), yelp/dom.js (DOM helpers)
  src/browser/    loginfarm.js, http.js, cookies.js (CDP + login; tunnel qua net/pool)
  src/core/       config, errors, forensics, geo, log, logger, lock, redact, schema, util
  src/ops/        hygiene.js (killTree + ProfilePolicy + cache), chrome, control, daemon
  src/net/        pool.js (keep-alive H2/TLS + openTunnel), fingerprint, exitGeo, proxyUrl
  test/           helpers.js + bridge/observer/policy-seed/execute-runner/adapter-yelp/
                  cli-ops/integration .test.js (offline; integration dùng loopback 127.0.0.1)
tools/            bridge-archive.js, staging-smoke.js (chạy tay sau staging, KHÔNG trong npm test)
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

# content: pre-generate offline (4 persona), review it, then post from the file
node agent/bin/cli.js gen --alias <A> --count 3 --out targets.txt --json
node agent/bin/cli.js batch --accounts inbox.txt --targets targets.txt --limit 3 --json

# quality gate
tsc -p tsconfig.json        # = npm run typecheck, 0 errors

# schema 11: review_history is permanent; clean never archives it
node agent/bin/cli.js backup --json            # -> bridge.db.backup-<ts>.db
node agent/bin/cli.js retry-dead --id <id> --unlock-email --force-unmutate --json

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

`batch --text auto` chỉ cho `--limit <= 3`; lô lớn hơn phải đi qua `gen --out` trước để
duyệt nội dung và không treo lô vì một lần gọi LLM 10-50s.

`--dry-run` là plan-only: 0 Chrome, 0 mạng, 0 ghi DB, 0 lockfile. Mặc định mọi batch là
`--limit 10`; `--all` phải chỉ định rõ.

## Profile snapshot & Sheet

Mỗi lần login, engine lưu tên/bạn bè/review/ảnh + home address vào `accounts`
(`profile_json`, `home_address`). Sau khi job xong (Chrome đã đóng), `sheet.autoSync`
đẩy các cột C/D/E/F/G/H + `Home address` lên Google Sheet; cookies KHÔNG bao giờ gửi lên.
Sync thành công + `sheet.clearSessionAfterSync` → xoá `accounts.session_json` (giữ profile_dir).

Đây là **mặc định**: mỗi lần enrich xong là một lần đẩy sheet, không cần gọi tay. Nếu lần
đẩy trước fail (mất mạng, timeout) thì job sau của cùng account sẽ thử lại; `profiles
--sync-sheet` chỉ còn là công cụ chạy tay/backfill. Tab thiếu cột `L` sẽ được tự nới rộng
(11 → 12 cột) trước khi ghi. Counter không đọc được (0) sẽ **không** ghi đè giá trị đang có
trên sheet.
Secret sheet nằm ở `agent/data/sheet.json` (gitignored) hoặc env `SPREADSHEET_ID` /
`GOOGLE_APPLICATION_CREDENTIALS`; `config.yaml` chỉ có `sheet.tab/autoSync/clearSessionAfterSync/configFile`.

```powershell
node agent/bin/cli.js profiles --json                     # xem snapshot
node agent/bin/cli.js profiles --sync-sheet --json        # đẩy lên sheet
node agent/bin/cli.js profiles --sync-sheet --append --json
```

## Guard reconcile

Mặc định bật: trước khi retry/mở lại form, `listMyReviews` phải chứng minh bài chưa lên.
Tắt bằng `--no-guard` (hoặc `--guard=false`, cấu hình `action.guard: false`) để chạy thẳng
login -> review -> observe; đổi lại là mất lớp chống trùng bài.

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
npm test          # offline suites + loopback/WAL/signal integration, DB tạm
node tools/staging-smoke.js --confirm-live --data <tempDir> --accounts <file> --proxy-file <file> --alias <A>
```

`staging-smoke.js` chỉ chạy tay sau T+3 trên môi trường staging thật: nó mở 1 Chrome qua
exit observer để kiểm tra đăng nhập + đọc trang `/biz/<alias>` rồi đóng sạch, **tuyệt đối
không bấm Post** và không ghi vào DB thật.

## Lịch sử

Bản thế hệ cũ (`runner/`, `pipeline/`, `stage/`, `autoreview/`) đã được xoá khỏi cây làm việc.
Toàn bộ lịch sử còn trong Git:

```
git show archive/pre-cleanup-c1b0dec:<path>
```
