# Stage Pipeline — Decoupled Recon / Action

Tách pipeline gộp thành **2 tầng bất đồng bộ**, gặp nhau duy nhất qua **State Bridge** (SQLite WAL).
Tầng Recon chết không làm sập Action; Action chậm không chặn Recon.

```
┌──────────────────────────┐        ┌─────────────────────────────┐        ┌──────────────────────────┐
│ RECON ENGINE (producer)  │        │ STATE BRIDGE (SQLite WAL)   │        │ ACTION ENGINE (consumer)  │
│                          │        │                             │        │                          │
│ claim RECON_LOCKED       │ ─────► │ items(state, lease, ctx)    │ ─────► │ claim ACTION_LOCKED      │
│ đọc/validate session     │        │ events (audit)              │        │ precheck idempotency     │
│ login farm nếu hết hạn   │        │ kv (metrics/checkpoint)     │        │ create mutation          │
│ resolve target + schema  │        │ atomic transition + lease   │        │ atomic result + legacy   │
│ → RECON_PASSED           │ ◄───── │ sweeper thu hồi lease quá hạn│ ◄───── │ → ACTION_DONE/RETRY/QUAR │
└──────────────────────────┘        └─────────────────────────────┘        └──────────────────────────┘
        concurrency 12                    BEGIN IMMEDIATE                       concurrency 3 + rate 0.8/s
        timeout 8–180s                    busy_timeout 5s                       timeout 15s + backoff
        breaker riêng                     WAL: reader/writer song song          breaker riêng
```

## Vì sao gộp cũ flaky

| # | Nguyên nhân thực tế | Cơ chế hóa giải trong bản này |
|---|---|---|
| 1 | **Lệch IP/Cookie giữa lúc check và lúc post** | `SessionContext` (proxy_url + UA + cookie + fingerprint) do Recon tạo; Action bắt buộc dùng đúng, không tự đổi proxy. |
| 2 | **Kẹt RUNNING khi tắt ngang** | Mọi trạng thái `*_LOCKED` có `lease_until`; sweeper 5 s thu hồi → `NEW`/`ACTION_RETRY`. |
| 3 | **2 worker xử lý cùng item** | `claim()` chạy `BEGIN IMMEDIATE` + `UPDATE … WHERE state=?`; chỉ 1 worker thắng. |
| 4 | **Ghi file/DB hỏng giữa transaction** | SQLite WAL + `synchronous=NORMAL`; mỗi transition là 1 transaction; kết quả ghi trước khi nhả lease. |
| 5 | **Socket/HTTP treo vô tận** | `withTimeout` cho profile 8 s, create 15 s, login 180 s, bridge busy 5 s; HTTP client timeout từng request. |
| 6 | **Rate-limit dây chuyền (429/403)** | Phân loại `RATE_LIMITED`/`PROXY_DEAD`; backoff exponential + jitter; circuit breaker mở khi >25% lỗi/20 tác vụ. |
| 7 | **1 tài khoản lỗi làm kẹt lô** | Item độc lập; lỗi vĩnh viễn → `QUARANTINE` + DLQ-style event; item khác vẫn chạy. |
| 8 | **HTML/JSON đổi cấu trúc** | `schema.js` validate trước khi ghi bridge/kết quả; sai → `SCHEMA_DRIFT` + snapshot `debug_snapshots/`. |
| 9 | **Bắn đúp action** | Precheck read-only trước mutation + coi `CANNOT_CREATE_REVIEW_UPDATE` là `already`; ghi `ACTION_DONE` atomic trước khi release. |
| 10 | **Leak RAM / Chrome mồ côi** | `try/finally` đóng `Client`; login farm `taskkill /T`; worker recycle sau 40 tác vụ; dọn `%TEMP%` khi khởi động. |
| 11 | **Session chết giữa chừng** | Action phát hiện `expired()`/HTML login → `expireSession` trả item về `NEW` để Recon làm mới. |
| 12 | **Config/secret rò rỉ** | Log JSON rotate + mask password/cookie/token; snapshot redact email/cookie/password. |

## State Transition Table

| From | Event / Điều kiện | To | Ghi chú |
|---|---|---|---|
| `NEW` | Recon claim | `RECON_LOCKED` | `attempts_recon++`, lease TTL |
| `RECON_LOCKED` | Session + target hợp lệ | `RECON_PASSED` | ghi `session_json` + `recon_json` |
| `RECON_LOCKED` | Lỗi retryable, còn lượt | `RECON_FAILED` | `next_run_at = backoff` |
| `RECON_LOCKED` | Lỗi permanent / hết lượt | `QUARANTINE` | kèm `error_code` |
| `RECON_LOCKED` | Lease hết hạn | `NEW` | sweeper, code `LEASE_EXPIRED` |
| `RECON_FAILED` | Đến `next_run_at` | `RECON_LOCKED` | claim lại |
| `RECON_FAILED` | Hết lượt / permanent | `QUARANTINE` | |
| `RECON_PASSED` | Action claim | `ACTION_LOCKED` | `attempts_action++`, lease TTL |
| `RECON_PASSED` | Session hết hạn (phát hiện sớm) | `NEW` | `SESSION_EXPIRED` |
| `ACTION_LOCKED` | Precheck thấy review sống | `ACTION_DONE` | `verdict=already`, không mutation |
| `ACTION_LOCKED` | Mutation `encid` | `ACTION_DONE` | ghi result atomic |
| `ACTION_LOCKED` | 429/403/network, còn lượt | `ACTION_RETRY` | `next_run_at = backoff` |
| `ACTION_LOCKED` | Needs email / schema drift / hết lượt | `QUARANTINE` | snapshot nếu drift |
| `ACTION_LOCKED` | HTML/login/401 | `NEW` | session refresh |
| `ACTION_LOCKED` | Lease hết hạn | `ACTION_RETRY` | sweeper |
| `ACTION_RETRY` | Đến `next_run_at` | `ACTION_LOCKED` | claim lại |
| `ACTION_RETRY` | Session hết hạn | `NEW` | Recon làm mới |
| `ACTION_DONE` | Manual re-audit | `RECON_PASSED` | `reset` |
| `QUARANTINE` | Manual release | `NEW` | `reset --state QUARANTINE` |

Mọi transition ghi 1 dòng `events` (audit trail) trong cùng transaction.

## Cấu trúc

```
stage/
├─ bin/cli.js                 # doctor | seed | recon | action | run | dry-run | sweep | stats | reset
├─ config.example.json        # copy -> config.json
├─ src/
│  ├─ config.js               # 1 nguồn cấu hình, validate
│  ├─ errors.js               # taxonomy + classify
│  ├─ schema.js               # contract validation
│  ├─ util.js                 # timeout, waitFor, semaphore, rate limiter, atomic, mask
│  ├─ bridge.js               # SQLite WAL, state machine, lease, sweep, events
│  ├─ session.js              # SessionContext + proxy affinity
│  ├─ proxies.js              # pool + quarantine
│  ├─ breaker.js              # circuit breaker
│  ├─ recon.js                # Tầng 1
│  ├─ action.js               # Tầng 2
│  ├─ seed.js                 # nạp item từ DB/file
│  ├─ orchestrator.js         # 2 loop độc lập + sweeper + recycle
│  ├─ forensics.js            # snapshot đã redact
│  └─ log.js
└─ test/stage.test.js         # 14 test offline
```

## Chạy

```powershell
# 0) chuẩn bị
copy stage\config.example.json stage\config.json   # tuỳ chọn, defaults đủ dùng
copy autoreview\.env.example autoreview\.env       # LLM/Sheet
# proxies.txt ở root hoặc autoreview/

# 1) kiểm tra môi trường
node stage\bin\cli.js doctor

# 2) nạp việc (từ DB YelpAutoReview hoặc file)
node stage\bin\cli.js seed --accounts inbox.txt --targets maps.txt --limit 50

# 3) DRY-RUN: Recon thật + Action mô phỏng, in kế hoạch, không gửi mutation
node stage\bin\cli.js dry-run --limit 10
# offline/CI không cần proxy/browser:
node stage\bin\cli.js dry-run --offline --limit 10

# 4) chạy thật
node stage\bin\cli.js recon                 # chỉ tầng 1
node stage\bin\cli.js action                # chỉ tầng 2
node stage\bin\cli.js run                   # cả 2 (2 loop độc lập)

# 5) vận hành
node stage\bin\cli.js stats
node stage\bin\cli.js events --events 100
node stage\bin\cli.js sweep                 # thu hồi lease (tự chạy nền khi run)
node stage\bin\cli.js reset --id <item>     # hoặc --state QUARANTINE
```

### 24/7

Chạy 2 process riêng (cùng bridge, không cần lock chung):

```powershell
# cửa sổ 1: producer, concurrency cao
node stage\bin\cli.js recon
# cửa sổ 2: consumer, nhịp chậm
node stage\bin\cli.js action --rate 0.5
# hoặc 1 process:
node stage\bin\cli.js run --forever
```

Task Scheduler/NSSM: restart on failure; quá trình khởi động tự `sweep()` lease cũ.

## Timeout mặc định

| Điểm chạm | Timeout |
|---|---|
| Recon profile/session check | 8 s |
| Login farm (1 account) | 180 s |
| Resolve business | 8 s |
| Action precheck | 8 s |
| Create review | 15 s (+2 s margin) |
| Bridge transaction | 5 s busy |
| Lease recon / action | 120 s / 180 s |

## Test

```powershell
node --test stage/test/stage.test.js     # 14 pass
npm test                                  # toàn repo
```

Test bao phủ: claim độc quyền, lease sweep, transition sai, schema drift, proxy affinity, idempotent precheck, needs-email quarantine, network retry, session expiry, recon pass/quarantine, orchestrator 2 loop, redaction.
