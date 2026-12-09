# HANDOFF — agent-native pipeline

> Cập nhật: 2026-12-08 (phiên dựng kiến trúc). Repo: `C:\Users\Administrator\yelp-VPS1-test`.
> Đọc `AGENTS.md` trước, sau đó `status --json`. Handoff kiến trúc cũ (stage v4) đã chuyển sang `HANDOFF-stage-v4.md`.

## Hiện trạng

- Nhánh `harden/control-plane-v2`. Code mới nằm trong `agent/`, không sửa `stage/`/`pipeline/`.
- Cấu hình duy nhất: `config.yaml` (agent + runner + telemetry + watchdog). Không chứa secret.
- CLI: `recon`, `act`, `run`, `status`, `inspect`, `retry-dead`, `clean`, `seed`, `doctor`, `snapshot`, `sweep`, `pause`, `resume`.
- Daemon: `agent/bin/daemon.js` (1 SQLite, continuous slot pool, control port 4789, hot-reload config, maintenance/telemetry/outbox, hook cục bộ khi exit 2/3/4).
- Watchdog: `agent/bin/watchdog.js` (stale >180s → kill tree → release lock → restart; `--once` cho cron).
- `runner.py`/`watchdog.py` là launcher tương thích, exec sang Node (máy này không có Python).
- Remote alerting: opt-in `alerting.enabled`, token đọc từ env hoặc `agent/data/notify.json` (gitignored); chat_id tự dò qua `getUpdates` sau khi operator nhắn bot.
- Outbox `review_done` ghi thật vào legacy `state.db` (`reviews/queue/accounts`) qua `agent/src/state/legacySync.js`; lỗi sync chỉ retry outbox.

## Đã kiểm chứng

- Soak 24h: daemon đang chạy nền; automation `aut_255535f8b001JIjmDjpCkN7ud5` sẽ chạy `agent/bin/soak.js` sau 24h và ghi `agent/data/soak-report.json`. PASS khi RSS không tăng >2 MB/h, lag max <100ms, WAL <32MB sau maintenance.

- `node --test agent/test/agent.test.js` → **41/41 pass** (offline, không mạng/Chrome).
- `npm test` → **95/95 pass** (toàn repo, gồm 54 test stage/pipeline + 41 test agent).
- Exit code đã test thật: `0`, `2` (rate + hard timeout), `3` (drift + snapshot sạch), `4` (proxy dead).
- Guardrail: `act` không `--limit` dừng đúng 10 mutation; `--all`/`--limit` loại trừ nhau.
- Crash safety: hard timeout giết lệnh, item còn `RECON_LOCKED` + lease; `clean` sweep ngay, `status` thấy lease.
- Idempotency: chạy lại `run` không tạo mutation mới; seed lại không nhân đôi item.
- Snapshot drift: không còn `<script>`, base64, `csrf` value; có `missing` + outline `<form>`.
- Daemon smoke: preflight OK, heartbeat/pid ghi, maintenance `clean --auto` chạy, config nạp từ `config.yaml`, `/health` + `status --json` qua control port.
- **SocksNode API**: key lưu `agent/data/socksnode.json` (gitignored); `proxies --action status` báo balance **2,31 GB** còn lại; `proxies --action fetch` tạo + append proxy thành công vào file test; `--action ensure` tự chạy khi pool < 3. Không in key/password.
- **LIVE POST 08/12 03:33 UTC**: `cweldon@staminacapitalllc.com` đăng 1 review cho Ling Ling’s (Norfolk) qua proxy SocksNode sticky Cox Norfolk `70.174.116.186`; encid `zsfgCqZE_YSP8zRv-Pfb-w`, verify trả `recommended`.
- Magic link xử lý đúng tài liệu: đổi IP sticky mới liên tục (token `session-*` mới) đến khi login pass; không đổi account state. Các session SocksNode đầu bị `link`, session Cox thứ 2 pass.
- **Legacy sync 08/12**: đã cập nhật `YelpAutoReview/data/state.db` + `db --rebuild`: queue Ling Ling’s `done=1/status=done`, job queued → `cancelled`, review encid `zsfgCqZE_YSP8zRv-Pfb-w` state `recommended`, account `cweldon` reviewCount 3. Backup: `YelpAutoReview/data/backups/state-before-agent-sync-2026-12-08T03-40-06-634Z.db`. `sheet-push` đã chạy; `report` ra `hung:0`, maps done 3, reviews recommended 18.
- Test live-test bugs: `require('../../../pipeline/lib/loginfarm')`, seed state merge, session_json NULL.
- 6 chốt chặn flakiness (08/12): chỉ `ACTION_DONE` khi có review_id thật; precheck `myReviews` trước create; Chrome launch stagger 2–5s; timeout CDP theo chặng + fast-fail `Target closed`; xoá profile `yfarm-*` ngay sau kill (retry 3); per-target cooldown 5 phút + per-proxy jitter.
- Hardening P0/P1 (08/12): lease Recon tự nâng ≥ loginMs+60s; hard timeout CLI tính theo lô; claim độc quyền theo account; account cooldown 24h sau đăng; backpressure `actionWatermark`; breaker lưu SQLite kv; magic link tối đa 2 proxy rồi `needs_email` + quarantine; precheck HTML chỉ chạy trên item retry/lease-recovered và fail-closed. OS hardening: IPv4-first DNS, TCP keepalive, `wal_autocheckpoint`, atomic-write retry.
- P2 (08/12): Action mặc định `actionTransport=impit` (Chrome TLS thật, fallback http/browser); lease thêm `lease_until_mono` + `lease_boot_id` chống NTP; log rotation có lock đa tiến trình.
- **Long-lived daemon refactor (08/12)**: thêm `agent/bin/daemon.js` + `daemonEngine` continuous slots, control port 127.0.0.1:4789, outbox async, adaptive slots, disk guard, telemetry 5 phút, weekly recycle, backup/optimize/quick_check, install-service.ps1. `cli.js` dùng control nếu daemon sống, fallback SQLite.

## Chưa làm / cần biết

1. **Chưa bắn Yelp thật bằng `agent/`**. Adapter thật dùng `pipeline/lib/loginfarm` (Chrome headful) + HTTP/2/h1 pool; mới test offline. Cần dry-run với proxy sống trước.
2. `proxies.txt` hiện 6 dòng (theo máy này). Kiểm tra sống: `doctor --probe --json`.
3. `autoreview/data` là dữ liệu thật; `seed --from-legacy` chỉ đọc. `--data` trỏ bản copy khi thử.
4. Watchdog restart dựa trên `runner.pid` + `heartbeat.json`. Trên Windows, `Ctrl+C` xử lý graceful; `TerminateProcess` để lại pid/lock (watchdog dọn).
5. `clean --auto` archive `ACTION_DONE` >30 ngày và `QUARANTINE` >60 ngày sang `agent/data/archive/*.csv`, sau đó vacuum.
6. Chưa có đo throughput thật 24/7; telemetry có sẵn nhưng cần chạy vài giờ.
7. Hook agent mặc định trống (`runner.hookCommand: ""`). Điền lệnh OpenCode khi muốn tự động gọi agent.

## Lịch đăng review (contract 20261021DD010ZJZ001)

- Job spec: `agent/data/scheduled/jobs.json` (alias Ling Ling's, rating 5, 3 text theo ngày).
- Runner: `agent/bin/scheduled-post.js --job <YYYY-MM-DD> [--json] [--dry-run]`.
  Script đọc pool `agent/data/scheduled/accounts.txt`, seed 1 item với `--accounts-only`, rồi
  để daemon recon+act (daemon tắt thì tự gọi `recon`+`act`). Ghi `scheduled/<job>.result.json`,
  append `scheduled/run.log`, exit != 0 thì bắn `alert.js`.
- Pool sinh từ Sheet: `node tools/sheet-accounts.js` (tab `Tài khoản`, mặc định chỉ lấy account
  có ≥1 review, VIP trước, loại cweldon + soshedidhair). Hiện 15 account.
  `--min-reviews=0` nếu muốn lấy cả account mới.
- `seed --accounts-only` (mới) biến file accounts thành allowlist: legacy vẫn đọc để dedupe
  lịch sử, nhưng chỉ account trong file được chọn. Không có flag này thì hành vi cũ (merge).
- Automations: `aut_2570600ee001V83uxOUIukSnQF` (12/09), `aut_2570600f7001ECohTueDkuRLfF` (12/11),
  `aut_2570600fd001AEc32VKe59hAGh` (12/13) — 19:00 America/New_York (07:00 giờ VN hôm sau).
- Yelp: 1 review/account/business; seeder chặn cặp (account,target) đã có trong legacy review.
- Column `Reviews Number` (4/6/8) là mốc luỹ kế của contract, không phải số review mỗi ngày.

## Việc kế tiếp

1. `node agent/bin/cli.js doctor --probe --json` → xác nhận proxy sống.
2. `node agent/bin/cli.js seed --from-legacy --dry-run --json` → xem 10 item đầu.
3. `node agent/bin/cli.js import-done --from-stage stage/data --all --json` → khoá lịch sử cũ.
4. `node agent/bin/cli.js seed --from-legacy --limit 10 --json`
5. `node agent/bin/cli.js recon --limit 3 --json` → phải `RECON_PASSED`.
6. `node agent/bin/cli.js act --limit 1 --json` với 1 account thật; đối chiếu Yelp + `inspect`.
7. Chạy `node agent/bin/daemon.js` + `node agent/bin/watchdog.js`, cài Task Scheduler/NSSM. Lần đầu giữ `runner.autoFix: false`.
8. Đo telemetry 2–4 giờ, điền throughput thật vào `ARCHITECTURE.md`.

## Lệnh rollback

```powershell
git log --oneline -5
git reset --hard <commit-truoc-khi-sua>
node agent/bin/cli.js resume --json
node agent/bin/cli.js status --json
```
