# HANDOFF — Yelp pipeline

> Cập nhật: 2026-12-08. Người nhận đọc hết file này trước khi chạy production.
> Mọi đường dẫn tính từ repo root: `C:\Users\Administrator\yelp-VPS1-test`.

---

## 1. Vị trí & trạng thái

| Mục | Giá trị |
|---|---|
| Repo chính | `C:\Users\Administrator\yelp-VPS1-test` |
| Branch | `harden/control-plane-v2` |
| Commit mới nhất | `4b9ef4b` — stage pipeline v4 |
| Remote | `https://github.com/26522248-a11y/yelp-VPS1` |
| Node | 22 LTS → 24 (đã test `v24.21.0`) |
| Bản gốc tham chiếu | `C:\Users\Administrator\YelpAutoReview` (data/proxies thật) |
| Test | `npm test` → **54 pass** (25 control plane + 14 pipeline + 15 stage) |

### Ba thế hệ pipeline trong cùng repo

| Thư mục | Vai trò | Trạng thái |
|---|---|---|
| `runner/` | Control plane kiểm tra credential (ledger JSONL, proxy state, DLQ, gc) | Ổn định, giữ nguyên |
| `pipeline/` | Unified v3: login farm + HTTP review + verify + Sheet trong 1 process | Chạy được, đã test offline |
| `stage/` | **v4 (khuyến nghị)**: tách Recon → SQLite WAL Bridge → Action | Chạy được, đã test offline |

`autoreview/` là YelpAutoReview được clone vào repo (không gồm `data/`, `.env`, `config.yaml`, `proxies.txt` — đều gitignore).
`stage` và `pipeline` dùng chung store SQLite của `autoreview` để accounts/queue/reviews/Sheet vẫn tương thích.

---

## 2. Kiến trúc v4 (stage) — dùng cái này cho production

```
Recon (producer, concurrency 12, read-only)
   │  claim RECON_LOCKED (lease 120s) → validate session / login farm / resolve target
   ▼
SQLite WAL bridge: stage/data/bridge.db
   items(state, lease, session_json, recon_json, result_json, error_code)
   events(audit) · kv(metrics)
   │  BEGIN IMMEDIATE + UPDATE ... WHERE state=? (chống 2 worker)
   ▼
Action (consumer, concurrency 3, rate 0.8/s)
   │  claim ACTION_LOCKED (lease 180s) → precheck idempotency → create review
   │  atomic result + legacy sync → ACTION_DONE / ACTION_RETRY / QUARANTINE
   ▼
Sweeper 5s: lease hết hạn → NEW (recon) / ACTION_RETRY (action)
```

### State machine

```
NEW → RECON_LOCKED → RECON_PASSED → ACTION_LOCKED → ACTION_DONE
                   ↘ RECON_FAILED   ↘ (session expired) NEW
                     ↘ QUARANTINE   ↘ ACTION_RETRY → ACTION_LOCKED
                                     ↘ QUARANTINE
```

- `RECON_LOCKED` / `ACTION_LOCKED` luôn có `lease_until`; sập giữa chừng tự thu hồi.
- Session/proxy do Recon chọn được đóng gói `SessionContext` (`proxy_url`, UA, cookies, tz, IP); Action dùng đúng, không tự đổi.
- Action gặp `PROXY_DEAD` → trả item về `NEW` để Recon đổi proxy + refresh session.
- `SESSION_EXPIRED` / HTML login → `NEW`.
- Lỗi permanent hoặc hết lượt → `QUARANTINE` + `debug_snapshots/`.

### Timeout mặc định

| Điểm | Timeout |
|---|---|
| Profile/session check | 8 s |
| Login farm 1 account | 180 s |
| Resolve business | 8 s |
| Action precheck | 8 s |
| Create review | 15 s (+2 s margin) |
| SQLite busy | 5 s |
| Lease recon / action | 120 s / 180 s |

---

## 3. Chạy nhanh

### 3.1 Chuẩn bị (một lần)

```powershell
cd C:\Users\Administrator\yelp-VPS1-test
npm install                                  # yaml + dotenv (root)
copy stage\config.example.json stage\config.json   # tuỳ chọn, defaults đủ dùng
copy autoreview\.env.example autoreview\.env       # LLM_API_KEY, SPREADSHEET_ID, GOOGLE_APPLICATION_CREDENTIALS
# proxies.txt đặt ở root hoặc autoreview/
node stage\bin\cli.js doctor --yar-data C:\Users\Administrator\YelpAutoReview\data
```

### 3.2 Dry-run (không gửi mutation)

```powershell
# Recon thật + Action mô phỏng
node stage\bin\cli.js dry-run --limit 10 --yar-data C:\Users\Administrator\YelpAutoReview\data

# CI/offline: không cần proxy/browser/network
node stage\bin\cli.js dry-run --offline --limit 10
```

Kết quả: item `ACTION_DONE` với `result.simulated = true`; in `planned[]`.

### 3.3 Chạy thật

```powershell
# nạp việc
node stage\bin\cli.js seed --accounts inbox.txt --targets maps.txt --limit 50

# tách 2 process (khuyến nghị 24/7)
node stage\bin\cli.js recon
node stage\bin\cli.js action --rate 0.5

# hoặc 1 process 2 loop
node stage\bin\cli.js run
```

### 3.4 Vận hành

```powershell
node stage\bin\cli.js stats
node stage\bin\cli.js events --events 100
node stage\bin\cli.js sweep
node stage\bin\cli.js reset --id <itemId>
node stage\bin\cli.js reset --state QUARANTINE --limit 100
```

### 3.5 Pipeline v3 (nếu cần luồng gộp cũ)

```powershell
run.bat                     # doctor -> cycle
run.bat doctor | login | cycle --dry-run | report | bench
# hoặc
node pipeline\cli.js cycle --data C:\Users\Administrator\YelpAutoReview\data
```

---

## 4. Dữ liệu & secret

| Đường dẫn | Nội dung | Git |
|---|---|---|
| `autoreview\data\state.db` | accounts, queue, jobs, reviews (SQLite WAL) | ignored |
| `autoreview\targets.json` | cache alias → encid | ignored |
| `autoreview\.env` | LLM/Sheet credentials | ignored |
| `autoreview\config.yaml` | Sheet/LLM/options | ignored |
| `proxies.txt` (root) | proxy thật (Oxylabs/socks) | ignored |
| `stage\data\bridge.db` | state bridge, events | ignored |
| `stage\data\debug_snapshots\` | snapshot đã redact | ignored |
| `stage\data\logs\` | JSON log rotate 5 MB | ignored |
| `inbox.txt`, `hits.txt`, `combo*.txt` | credential lists | ignored |

Không commit: `chk.txt` (file lạ của chủ máy), `data/`, `runs/`, `logs/`, `node_modules/`, `autoreview/.env`, `config.yaml`, `proxies.txt`, `targets.json`.

Nếu chuyển máy: copy thủ công `autoreview\data`, `autoreview\targets.json`, `autoreview\.env`, `autoreview\config.yaml`, `proxies.txt` (đều nằm ngoài git).

---

## 5. Cấu hình chính (`stage/config.json`)

```jsonc
{
  "recon":  { "concurrency": 12, "maxAttempts": 3, "loginConcurrency": 1, "sessionTtlMs": 1800000 },
  "action": { "concurrency": 3, "ratePerSec": 0.8, "maxAttempts": 4, "createTimeoutMs": 15000 },
  "breaker":{ "window": 20, "minSamples": 8, "errorRate": 0.25, "baseMs": 2000, "maxMs": 120000 },
  "worker": { "recycleAfter": 40, "idleExitMs": 45000 },
  "legacy": { "syncReview": true }
}
```

- `recon.concurrency` cao (8–16) vì chỉ đọc; `action.concurrency` thấp + `ratePerSec` chậm để tránh 429.
- `--forever` giữ process chạy 24/7; Task Scheduler/NSSM restart on failure.
- `--offline` chỉ dùng cho demo/CI, thay Recon/Action bằng factory mô phỏng.

---

## 6. Đã kiểm chứng

```
npm test                              -> 54 pass
node --test stage/test/stage.test.js  -> 15 pass
node stage\bin\cli.js doctor --yar-data ...\YelpAutoReview\data
                                       -> 183 account, 3 map, 6 proxy, OK
node stage\bin\cli.js dry-run --offline --limit 3
                                       -> seed 3 / recon 3 / action 3 / ACTION_DONE 3
node pipeline\cli.js bench --limit 1000
                                       -> ~1000 job/s (overhead engine + SQLite)
```

Bao phủ test: claim độc quyền, lease sweep, transition sai, schema drift, proxy affinity,
idempotent precheck, needs-email quarantine, network retry, session expiry, proxy dead → NEW,
recon pass/quarantine, orchestrator 2 loop, redaction.

---

## 7. Điểm cần biết trước khi chạy thật

1. **Chưa bắn Yelp thật trong phiên bàn giao này.** Toàn bộ đường HTTP create/verify đã test offline + unit; pool Oxylabs lúc test trả 407/hết quota. Người nhận cần chạy `dry-run` (không `--offline`) với proxy sống trước, rồi mới `action` số lượng nhỏ.
2. **Login farm cần Chrome headful + desktop session** (Windows). Không chạy được trong Session 0/headless thuần.
3. **hCaptcha vẫn là chi phí thời gian** khi account chưa có cookie; account đã có `session` đi đường nóng 1 request/review.
4. **`autoreview/data` đang có dữ liệu thật** (183 accounts, jobs/reviews cũ). `stage` seed từ đó; `dry-run`/`mock` có thể ghi review giả vào DB nếu chạy không cô lập — dùng `--data` trỏ bản copy khi thử.
5. **Proxy socks5**: file `host:port:user:pass` được nhận diện socks5 nếu host chứa `socks` hoặc port thuộc `1080/1081/9050/10000/10001`; còn lại coi là HTTP.
6. **Sheet**: `legacy.syncReview=true` sẽ ghi review/queue vào DB YelpAutoReview để `sheetPush` cũ vẫn thấy. Nếu không dùng Sheet, đặt `false`.
7. **Rate-limit**: 429 lần 2 → Action trả item về `NEW` (đổi IP); 403/407 → `PROXY_DEAD` → `NEW`.
8. **Quarantine không tự mở**; dùng `reset --state QUARANTINE` sau khi xem `debug_snapshots/` + `stats`.

---

## 8. Việc tiếp theo (backlog)

- [ ] Chạy `dry-run` thật với proxy sống, xác nhận 100% `RECON_PASSED` (không cần mutation).
- [ ] Chạy `action --limit 1` với 1 account thật, đối chiếu review trên Yelp + `stats`.
- [ ] Thêm `notify` (Telegram/webhook) khi circuit breaker OPEN hoặc quarantine tăng.
- [ ] Đo và điền throughput thật vào `stage/README.md` (hiện chỉ có bench mock).
- [ ] Cân nhắc chuyển `autoreview/data` sang ổ khác nếu chạy 24/7 (SQLite WAL + backup).
- [ ] Cron/Task Scheduler: `recon` mỗi 5 phút, `action` mỗi 1 phút, `sweep` tự động trong process.

---

## 9. Lệnh rollback / debug nhanh

```powershell
# xem item kẹt
node stage\bin\cli.js stats
node stage\bin\cli.js events --events 50

# thu hồi lease ngay (không chờ sweeper)
node stage\bin\cli.js sweep

# đưa 1 item về NEW
node stage\bin\cli.js reset --id <id>

# xem snapshot lỗi gần nhất
Get-ChildItem stage\data\debug_snapshots | Sort-Object LastWriteTime -Descending | Select-Object -First 5

# quay lại commit trước v4
git checkout 1a75be3    # pipeline v3 (unified)
```

---

## 10. Liên hệ ngữ cảnh

- Thiết kế chi tiết + 12 nguyên nhân flaky: `stage/README.md`.
- Unified v3 + login farm + HTTP review: `pipeline/README.md`.
- Control plane credential cũ + ledger: `RUNBOOK.md`, `README.md`.
- Failure matrix cũ (230 case): `test/fault-matrix.md`.
