# Kiến trúc — Decoupled 2-Stage + Agent-Native + Self-Healing 24/7

Phiên bản: 1.0 (2026-12-08). Mã nguồn: `agent/`. Cấu hình: `config.yaml`.

---

## 1. Sơ đồ tổng thể

```
                  ┌──────────────────────────── config.yaml ────────────────────────────┐
                  │ agent.*        runner.*        telemetry.*        watchdog.*          │
                  └───────────────┬───────────────────────────────┬──────────────────────┘
                                  │                               │
                 ┌────────────────▼───────────────┐   ┌───────────▼──────────────────────┐
                 │ Watchdog (process riêng)        │   │ Long-lived daemon 24/7                  │
                 │ • heartbeat > 180s = treo       │   │ • 1 SQLite WAL + 1 slot pool      │
                 │ • kill process tree (Chrome)    │   │ • outbox + maintenance + backup   │
                 │ • xoá lock chết, spawn lại      │   │ • control HTTP 127.0.0.1:4789     │
                 │ • giới hạn restart/giờ          │   │ • adaptive slots + telemetry      │
                 └────────────────┬───────────────┘   └───────────┬──────────────────────┘
                                  │ spawn                         │ engine trực tiếp   
                                  └───────────────┬───────────────┘
                                                  ▼
                                    CLI nguyên tử (agent/bin/cli.js)
                                    stdout = 1 JSON, exit 0/1/2/3/4
                                                  │
                     ┌────────────────────────────┴────────────────────────────┐
                     ▼                                                         ▼
        Recon Engine (producer, 6 luồng)                       Action Engine (consumer, 2 luồng, 0.8/s)
        • validate cookie / login farm                         • precheck idempotency (read-only)
        • resolve business                                     • create review (hard timeout)
        • chốt SessionContext                                  • verify/đối chiếu, ghi kết quả
                     │                                                         │
                     └──────────────────► SQLite WAL bridge ◄───────────────────┘
                         items · accounts · targets · events · runs
                         state + lease_until + session_json + drift_json
```

Nguyên tắc: Recon và Action **không gọi nhau**. Chúng chỉ gặp nhau qua các dòng trạng thái trong SQLite.
Action lỗi không thể làm Recon dừng (khác process, khác breaker, khác concurrency).

---

## 2. Bảng chuyển trạng thái

| Từ | Sang | Điều kiện / tác nhân | Lease | Ghi chú |
|---|---|---|---|---|
| `NEW` | `RECON_LOCKED` | Recon claim (`BEGIN IMMEDIATE`) | 120s | 2 worker không thể claim cùng item |
| `RECON_LOCKED` | `RECON_PASSED` | Session + target hợp lệ, schema recon pass | xoá | ghi `session_json`, `recon_json` |
| `RECON_LOCKED` | `RECON_FAILED` | lỗi tạm (timeout/proxy/session) | xoá | `next_run_at = now + backoff` |
| `RECON_LOCKED` | `QUARANTINE` | lỗi vĩnh viễn / drift / hết attempts | xoá | dead-letter |
| `RECON_FAILED` | `RECON_LOCKED` | quay lại hàng đợi | 120s | |
| `RECON_PASSED` | `ACTION_LOCKED` | Action claim | 180s | dùng đúng `SessionContext` |
| `RECON_PASSED` | `NEW` | session TTL hết hạn trước khi tới lượt | xoá | Recon làm mới |
| `ACTION_LOCKED` | `ACTION_DONE` | create/already thành công | xoá | atomic + idempotent |
| `ACTION_LOCKED` | `ACTION_RETRY` | lỗi tạm, còn attempts | xoá | backoff |
| `ACTION_LOCKED` | `QUARANTINE` | vĩnh viễn / drift / cần email | xoá | |
| `ACTION_LOCKED` | `NEW` | `PROXY_DEAD`, `SESSION_EXPIRED`, 429 lần 2 | xoá | đổi IP + login lại |
| `ACTION_RETRY` | `ACTION_LOCKED` | tới `next_run_at` | 180s | |
| `QUARANTINE` | `NEW` | `retry-dead` có chủ đích | xoá | không tự mở |
| `ACTION_DONE` | `RECON_PASSED` | chỉ khi `retry-dead --state ACTION_DONE --all` | 120s | chống đăng trùng |
| `*_LOCKED` | `NEW`/`ACTION_RETRY` | sweeper: lease hết hạn / `clean` (force) | xoá | sập điện không kẹt |

Bất biến:
- Mọi transition là `UPDATE ... WHERE id=? AND state IN (...)`; sai state → lỗi, không ghi đè.
- `UNIQUE(account,target)` + `UNIQUE(idem_key)` chặn seed trùng.
- `ACTION_DONE` là terminal; `reset` xoá cả `session_json`, `drift_json`.

---

## 3. Mười hai điểm sập/flaky và cách đã xử lý

| # | Kịch bản 24/7 | Hậu quả cũ | Cơ chế mới | File |
|---|---|---|---|---|
| 1 | Agent sửa parser xong chạy cả danh sách | bắn hàng loạt | `--limit` mặc định 10, `--all` phải chỉ định; reservation nguyên tử nên N worker không vượt budget | `cli/args.js`, `engines/orchestrator.js` |
| 2 | Tràn context vì log/HTML thô | agent mất ngữ cảnh | stdout 1 JSON; log ra file; snapshot chỉ outline đã strip script/style/svg/base64 | `cli/output.js`, `core/forensics.js` |
| 3 | Treo terminal do chờ stdin | watchdog không biết | không có prompt; parser strict; `stdin` không đọc; test "never waits on stdin" | `cli/args.js`, test |
| 4 | Lệnh chạy vô hạn | tốn tài nguyên | hard timeout toàn command; mọi socket/DB/Chrome có timeout riêng | `cli/context.js`, `net/pool.js` |
| 5 | Sập giữa chừng để lại `*_LOCKED` | account kẹt vĩnh viễn | lease `lease_until`; sweeper 5s; `clean` force-reclaim sau crash; WAL | `state/bridge.js` |
| 6 | Bắn trùng sau khi phiên AI reset | 2 review cùng account/biz | `UNIQUE(account,target)` + `idem_key` + precheck + `ACTION_DONE` terminal | `state/bridge.js`, `engines/action.js` |
| 7 | Recon và Action lệch IP/cookie | Yelp chặn, magic link | `SessionContext` bất biến (proxy+UA+cookies+TZ+IP), Action chỉ dùng lại; TTL 30 phút | `state/session.js` |
| 8 | Proxy chết nhưng vẫn xoay vòng | 100% fail | health score, 5 lần lỗi → cooldown 30 phút, 407 → dead, tự hồi khi probe OK | `state/proxies.js` |
| 9 | 429/breaker làm sập cả pipeline | không ai chạy | breaker riêng từng tầng, backoff+jitter, exit 2 cho agent | `core/breaker.js`, `engines/orchestrator.js` |
| 10 | Snapshot drift chứa cookie/token | lộ secret vào LLM | deep redaction + HTML outline + mask proxy; `latest_drift.json` chỉ có field thiếu | `core/redact.js`, `core/forensics.js` |
| 11 | SQLite WAL phình sau nhiều tuần | đĩa đầy, chậm | `clean --auto`: retention, archive CSV, `wal_checkpoint(TRUNCATE)`, VACUUM | `cli/commands.js`, `state/bridge.js` |
| 12 | Process treo nhưng vẫn giữ lock | không restart được | watchdog ngoài kill cả cây; heartbeat 30s; stale >180s; lock chết bị xoá | `ops/watchdog.js` |

Thêm: RAM leak do worker/Chrome → recycle adapter sau 40 tick, kill tree khi shutdown, prune cache/profile >24h.
CPU spike khi parse HTML lớn → `worker_threads` (`core/cpu.js`), fallback sync.

---

## 4. Giao thức CLI cho AI Agent

- Mọi lệnh: `node agent/bin/cli.js <cmd> [--flags] --json`.
- stdout: đúng **một** object JSON. Không HTML, không stack, không payload.
- Object gồm: `ok, cmd, code, exit, at, ms, summary, next[]`, tuỳ lệnh có `data` (đã redact, capped).
- Log chi tiết: `agent/data/logs/agent-YYYY-MM-DD.log` (JSONL, rotate 5 MB × 4).
- Exit code: `0` ok, `1` config/usage, `2` rate/breaker/timeout, `3` schema drift, `4` proxy/session.
- `next[]` luôn có 1–6 lệnh gợi ý; agent không cần suy luận lại từ đầu sau compact.

Ví dụ envelope drift:

```json
{
  "ok": false, "cmd": "run", "code": "SCHEMA_DRIFT", "exit": 3, "ms": 1099,
  "summary": {"processed": 2, "reconPassed": 1, "done": 0, "quarantine": 1,
              "drift": 1, "errors": "SCHEMA_DRIFT:1", "stopped": "budget"},
  "next": ["node agent/bin/cli.js inspect --snapshot --json",
           "node agent/bin/cli.js snapshot --lines 40",
           "node agent/bin/cli.js status --json"],
  "data": {"drift": [{"file": ".../debug_snapshots/latest_drift.html",
                      "missing": ["0.data.createReview", "0.errors"]}]}
}
```

---

## 5. Long-lived Daemon + Watchdog

**Daemon** (gent/bin/daemon.js + gent/src/ops/daemon.js)
- 1 process, 1 SQLite WAL connection, 1 continuous slot pool cho cả Recon và Action.
- Mỗi slot claim item kế tiếp ngay khi rảnh; task chậm chỉ chiếm slot của nó.
- Adaptive concurrency: giảm slot khi event-loop lag/heap vượt ngưỡng, tăng lại sau 60s ổn định.
- Control HTTP W.0.0.1:4789: /health /status /metrics /pause /resume /stop /reload; ghi state kèm X-Control-Token.
- Outbox: ACTION_DONE ghi outbox trong cùng transaction; worker riêng retry, lỗi sync không rollback trạng thái.
- Maintenance: PRAGMA optimize, quick_check, VACUUM INTO backup hằng ngày, prune backup, gzip/cap log.
- Disk guard 60s: dưới daemon.minFreeGb → pause + PAUSED_NEEDS_HUMAN; hồi phục thì resume.
- Telemetry 5 phút: RSS, heap, event-loop lag, DB/WAL size, disk free, p50/p95/p99.
- Graceful stop: ngừng claim → chờ in-flight tối đa unner.shutdownGraceSec (mặc định 90s) → outbox flush → WAL checkpoint → đóng DB.
- Hot-reload /reload: validate config mới trước, lỗi thì giữ nguyên config cũ.

**Watchdog** (gent/bin/watchdog.js)
- Singleton lock watchdog.lock; vòng 30s.
- Heartbeat cũ >180s hoặc pid chết → 	askkill /T /F (Windows) / kill group (POSIX) → xoá gent.lock chết → spawn daemon detached.
- Không restart nếu không có pid file và heartbeat state=stopped (tôn trọng lệnh dừng của người).
- Giới hạn 5 restart/giờ; vượt → log, chờ (tránh loop).
- --once để chạy bằng cron/Task Scheduler.

---

## 6. Bảo trì dài hạn

`clean --auto` (daemon gọi mỗi ngày sau `maintenanceHour`):
1. Sweep toàn bộ lease còn lại (an toàn vì đang giữ lock).
2. Xoá events > 30 ngày, runs > 90 ngày.
3. Xoá snapshot drift > 7 ngày hoặc vượt 20 file.
4. Xoá cache/profile Chrome > 24h.
5. Archive `ACTION_DONE` > 30 ngày và `QUARANTINE` > 60 ngày → `agent/data/archive/items-YYYYMM.csv`.
6. `wal_checkpoint(TRUNCATE)` + archive + profile/cache prune.
   **VACUUM tách riêng:** `clean --auto` không bao giờ VACUUM khi active; chỉ `clean --vacuum` hoặc khi đang `pause` và đáo hạn 7 ngày.

---

## 7. Bản đồ 8 nhóm / 34 hạng mục

| Nhóm | Hạng mục | Nơi thực hiện |
|---|---|---|
| 1 | 1–4 | `state/bridge.js` (claim/lease/transition), `engines/{recon,action}.js` |
| 2 | 5–7 | `bridge.completeAction`, `atomicWrite`, `QUARANTINE` + `retry-dead` |
| 3 | 8–11 | `state/session.js`, `state/proxies.js`, `core/breaker.js` |
| 4 | 12–16 | `net/pool.js` (h2/keep-alive), API-first adapter, `core/cpu.js`, hard timeouts, worker recycle + watchdog kill tree |
| 5 | 17–19 | `core/schema.js`, `core/errors.js`, `core/forensics.js` |
| 6 | 20–23 | `cli/args.js`, `cli/output.js`, `core/errors.js`/exit, `core/redact.js` |
| 7 | 24–29 | `ops/daemon.js` (hook, loop breaker, control), `AGENTS.md`, `HANDOFF.md` |
| 8 | 30–34 | `ops/watchdog.js`, signal/hot-reload, inbox watcher, `clean --auto`, `doctor` + telemetry |

Ghi chú: **remote alerting là opt-in qua env** (`AGENT_WEBHOOK_URL`, `AGENT_TELEGRAM_*`); mặc định chỉ hook cục bộ (`runner.hookCommand`), log, và `PAUSED_NEEDS_HUMAN`.

---

## 8. Triển khai

```powershell
# 0) chuẩn bị
npm install
copy autoreview\.env.example autoreview\.env
# proxies.txt đặt ở root; mỗi dòng: http://user:pass@host:port | host:port:user:pass | socks5://...

# 1) preflight
node agent/bin/cli.js doctor --probe --json

# 2) nạp việc, xem trước
node agent/bin/cli.js seed --from-legacy --dry-run --json
node agent/bin/cli.js seed --from-legacy --limit 10 --json

# 3) dry-run (không mutation)
node agent/bin/cli.js run --offline --limit 3 --dry-run --json   # CI
node agent/bin/cli.js run --limit 3 --dry-run --json             # recon thật + action mô phỏng

# 4) batch thật nhỏ
node agent/bin/cli.js act --limit 1 --json
node agent/bin/cli.js status --json
```

Mô phỏng drift + rollback:

```powershell
$env:AGENT_MOCK_DRIFT='1'
node agent/bin/cli.js run --offline --limit 1 --json    # exit 3
$env:AGENT_MOCK_DRIFT=''
node agent/bin/cli.js inspect --snapshot --json
node --test agent/test/agent.test.js
git reset --hard HEAD   # nếu bản sửa làm test đỏ
```

Chạy 24/7:

```powershell
# console
node agent/bin/daemon.js
node agent/bin/watchdog.js

# Windows Task Scheduler (2 task, chạy khi logon)
schtasks /create /tn "AgentDaemon"  /tr "node C:\Users\Administrator\yelp-VPS1-test\agent\bin\daemon.js"   /sc onlogon /rl highest /f
schtasks /create /tn "AgentWatchdog" /tr "node C:\Users\Administrator\yelp-VPS1-test\agent\bin\watchdog.js" /sc minute /mo 5 /rl highest /f
```

NSSM:

```powershell
nssm install AgentDaemon   "C:\Program Files\nodejs\node.exe" "agent\bin\daemon.js"
nssm set AgentDaemon AppDirectory "C:\Users\Administrator\yelp-VPS1-test"
nssm install AgentWatchdog "C:\Program Files\nodejs\node.exe" "agent\bin\watchdog.js"
```

systemd:

```ini
[Unit]
Description=Agent pipeline server
After=network.target

[Service]
WorkingDirectory=/opt/yelp-VPS1-test
ExecStart=/usr/bin/node agent/bin/daemon.js
Restart=always
RestartSec=5
KillMode=control-group

[Install]
WantedBy=multi-user.target
```

(Watchdog là service riêng, `Restart=always`; hoặc dùng `.timer` gọi `watchdog.js --once` mỗi 5 phút.)

---

## 9. Giới hạn đã biết

1. Adapter Yelp thật chưa được bắn trong phiên này; chỉ mock/offline test. Phải dry-run với proxy sống trước.
2. Login lạnh cần Chrome headful (kế thừa `pipeline/lib/loginfarm.js`); không chạy Session 0/headless.
3. `runner.py`/`watchdog.py` là launcher vì máy này không có Python; logic nằm ở Node.
4. Telemetry đo process daemon; số socket của Chrome do Chrome quản lý (watchdog kill theo cây).
5. Throughput thật chưa đo; bench mock chỉ phản ánh overhead.
6. `actionTransport: impit` (mặc định) dùng Chrome TLS thật (impit) cho `createReview`; `http` là Chrome-like Node OpenSSL (không JA3 byte-identical); `browser` chạy trong Chrome nếu cần kiểm chứng độc lập.
7. `import-done` chỉ đọc `stage/data/bridge.db` trạng thái `ACTION_DONE`; chạy `--dry-run` trước, `--all` khi đã đối chiếu.
