# RUNBOOK — vận hành runner

Tài liệu vận hành. Mọi lệnh chạy từ thư mục gốc repo trên VPS.

## 0. Stage pipeline v4 (tách lớp)

- 2 tầng độc lập: `recon` (producer) → SQLite WAL bridge → `action` (consumer).
- `node stage\bin\cli.js doctor | seed | recon | action | run | dry-run | stats | sweep | reset`.
- Dry-run: `node stage\bin\cli.js dry-run --limit 10` (Recon thật + Action mô phỏng).
- Offline/CI: thêm `--offline`.
- Chi tiết state table + 12 nguyên nhân flaky + timeout: `stage/README.md`.
- Bridge: `stage/data/bridge.db` (WAL), events audit, lease 120/180 s, sweeper 5 s.

## 0.1 Unified pipeline v3

- 1-click: `run.bat` (Windows) hoặc `./run.sh` → `doctor` + `cycle`.
- Lệnh: `doctor | import --file inbox.txt | login | cycle [--dry-run|--mock] | post | verify | report | bench | proxies | dlq`.
- Kiến trúc, 10 kịch bản sập, số đo: `pipeline/README.md`.
- Dữ liệu: `autoreview/data` (SQLite WAL + state journal + DLQ + metrics). Log: `pipeline/data/logs` hoặc `data/logs`.
- Đường nóng không mở Chrome; chỉ account chưa có cookie mới vào login farm.

## 1. Entrypoint

- `node runner/run.js <command>` — entrypoint cũ (control plane kiểm tra credential).
- `node pipeline/cli.js <command>` — entrypoint mới (login + review + verify + Sheet).
- npm scripts có sẵn: `doctor`, `run`, `resume`, `report`, `status`, `maintain`, `acceptance`, `test`.
- `gate` không có npm script — chỉ gọi qua `run.js`.

Danh sách command: `doctor`, `gate`, `run`, `report`, `status`, `maintain`, `db`, `backup`, `smoke`, `acceptance`.

## 2. Lần đầu trên box mới

Cách nhanh: chạy `run.bat` (Windows) hoặc `./run.sh` (Linux/macOS) — tự tạo `config.json`,
cài dependency, chạy `doctor`, rồi `run --resume`.

Thủ công:

1. `cp config.example.json config.json`
2. Đưa proxy vào `proxies.txt`.
3. `node runner/run.js doctor` — preflight, in JSON, exit 2 nếu fail.
4. `node runner/run.js smoke` — offline mock.
5. `node runner/run.js smoke --real` — kiểm tra proxy/luồng thật.
6. `node runner/run.js run --source combo.txt`

## 3. Command thường dùng

| Lệnh | Việc |
|---|---|
| `node runner/run.js doctor` | preflight, JSON, exit 2 khi fail (kèm `hint` tiếng Việt) |
| `node runner/run.js gate` | chỉ có ở run.js |
| `node runner/run.js run --source combo.txt` | ingest + plan + chunks + workers + ledger + report |
| `node runner/run.js report` | dựng lại report từ ledger |
| `node runner/run.js status --json` | trạng thái hiện tại dạng JSON |
| `node runner/run.js maintain` | dọn dẹp theo retention |
| `node runner/run.js db --rebuild` | dựng lại snapshot từ ledger |
| `node runner/run.js db --verify` | kiểm torn line, seq gap, attempt trùng |
| `node runner/run.js gc` | dọn port/lock/profile mồ côi (`--kill` để kill Chrome sót) |
| `node runner/run.js backup` | backup ledger + config kèm manifest sha256 |
| `node runner/run.js smoke` | test offline, mock |
| `node runner/run.js smoke --real` | test với proxy thật |
| `node runner/run.js acceptance` | chạy acceptance |

## 4. Flag của `run`

- `--source combo.txt` — file nguồn.
- `--resume` — hành vi mặc định; creds đã terminal thì bỏ qua.
- `--from N` — bắt đầu từ vị trí N.
- `--take N` — giới hạn số dòng lấy trong lượt này.
- `--mock` — chạy mock, không đụng mạng.
- `--dry` — lập kế hoạch, không thực thi.
- `--recheck` — chạy lại creds đã terminal (re-test terminal creds).
- `--workers N` — số worker.
- `--chunk N` — kích thước chunk.
- `--config <file>` — trỏ config khác.
- `--force-unlock` — xoá lock khi bị kẹt.

## 5. Chạy nền

- Watch: `node runner/watch.js --interval 600 --max-hours 24 --source combo.txt`
- Dashboard: `node runner/dashboard.js --port 8787` — in ra URL kèm token.

## 6. Exit codes

- `0` — ok.
- `2` — preflight fail (hoặc đĩa < 2 GB).
- `3` — pool chết.
- `4` — partial: còn dòng retryable hoặc chunk fail.
- `5` — lỗi config.
- `6` — lock đang bị giữ.

## 7. State

- `data/ledger.jsonl` — nguồn sự thật, append-only. Event: `run.start`, `source.ingest`, `chunk.start`, `attempt`, `chunk.taint`, `chunk.end`, `run.end`.
- `data/ledger.snapshot.json` — dẫn xuất, xoá được, dựng lại bằng `db --rebuild`.
- `data/lock.json` — lock single-writer (pid + heartbeat, ttl 120s, heartbeat 30s). Lock cũ tự động được lấy; `--force-unlock` xoá tay.
- `data/ports.json` — cặp port relay/CDP của worker đang chạy.
- `runs/<runId>/<chunkId>.jsonl` — bằng chứng thô từ worker.
- `runs/<runId>/report.json`, `runs/report.json` — view mới nhất.
- `logs/app-YYYY-MM-DD.log` — log JSON, rotate ở 5 MB.
- `sources/<sha>.jsonl` — bản mirror danh sách đã chuẩn hoá (tuỳ chọn).

## 8. Config

- `config.example.json` là schema; copy sang `config.json` (đã gitignore).
- Key lạ và sai kiểu là hard error.
- `_hash` được ghi log mỗi run.
- Env overlay chỉ có: `CHROME`, `PROXIES_FILE`, `LOG_LEVEL`.
- Timezone target tự suy ra từ proxy exit; chỉ set `target.timezone` khi cần override.

## 9. Recipes sự cố

- Crash / mất điện: chạy lại đúng lệnh cũ. Ledger bỏ qua creds đã ghi; chunk crash giữ nguyên id (chunk fail không tăng generation).
- Ctrl-C: worker ghi `interrupt`, tự kill cây Chrome của mình, xoá profile.
- Lock kẹt: xem `status`, rồi `run --force-unlock`.
- Pool cạn: 3 wave liên tiếp 0 dòng → exit 3, state nguyên vẹn. Xoay `proxies.txt`, chạy lại. `gate` in bảng reputation (`data/proxies.json`).
- Đĩa dưới `worker.minFreeGB` (1.8 GB): runner abort exit 2; `maintain`/`gc` dọn profile `cdp-*` cũ, runs/logs cũ, chặn cache.
- Ledger nghi hỏng: `db --verify`. Torn line được tự cắt khi mở; dòng hỏng vào `data/ledger.bad.jsonl`. Exit 4 = cần xem.
- `tz_mismatch`: browser clock lệch geo; kiểm `event:tz`, sửa map/session, không tăng budget.
- `session_mismatch`: IP đổi giữa chunk (provider rotate); account bị đánh dấu, chunk dừng trước khi đốt 250 POST.
- `session_ttl`: chunk chạm hạn sticky session; rows còn lại tự vào chunk mới.
- Bão link/unable: gate taint chunk (`chunk.taint`); `status` báo SLO breach link-rate > 0.15 → xoay account proxy, chạy lại; dòng bị taint được retry và không tiêu retry budget.
- `tokfail`: tokLen 0, không tốn POST, không bị tính tiền, retry lane khác.
- `403`: xoay IP. `407`: hết quota Oxylabs, bỏ account đó.
- Hợp đồng verdict: terminal = `success` | `invalid` | `closed`. Còn lại đều retryable và vào lại queue. `link`/`unable` là trả lời mức IP, không bao giờ là verdict.
- Chỉ cần dựng lại report: `node runner/run.js report`.
- Dòng không bao giờ ra verdict (input hỏng, retry cạn) nằm ở `data/failed_items.jsonl` — sửa input rồi chạy lại file đó như source bình thường.
- Yelp đổi DOM: sửa `target.selectors` trong `config.json` (`form`, `csrf`, `widget`) rồi chạy `smoke`; không cần sửa code.
- Proxy mới giữa run: sửa `proxies.txt`, wave kế tiếp tự đọc lại (không cần restart).
- Chrome sót sau crash: `node runner/run.js gc --kill` (chỉ kill process có marker profile của tool).

## 10. Retention

runs 30 ngày, logs 14 ngày, cache 64 MB (`config.retention`). `maintain` là lệnh áp dụng.

## 11. Test

`npm test` chạy 14 test offline (unit + mock integration: idempotency, crash/resume, tainted retry, lock).
