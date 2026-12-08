# Unified Yelp pipeline (v3)

Gộp **login/session** của `yelp-VPS1-test` với **review/verify/Sheet** của `YelpAutoReview`
thành **một tiến trình**. Mục tiêu: đường nóng chỉ còn **1 request HTTP / review**, không mở
browser; đường lạnh (account chưa có cookie) dùng **login farm 1 Chrome nhiều lane** rồi post
ngay trên cùng session/IP.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ pipeline/cli.js  (cycle | login | post | verify | report | doctor | bench)   │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │
      ┌─────────▼──────────┐        ┌─────────────────────────────┐
      │ Planner            │        │ StateStore + DLQ            │
      │ queue → jobs       │        │ state.json + journal.jsonl  │
      │ resolve encid/geo  │        │ atomic write, replay, idem  │
      │ text (cache/LLM)   │        └─────────────┬───────────────┘
      └─────────┬──────────┘                      │
                │                                 │
   ┌────────────▼─────────────┐       ┌───────────▼──────────────┐
   │ WARM (cookie còn hạn)    │       │ COLD (chưa có session)    │
   │ 1 POST /gql/batch        │       │ loginFarm: 1 Chrome       │
   │ Client keep-alive + proxy│       │ 2–4 lane, mint+POST login │
   │ concurrency 8–32         │       │ capture full cookie jar   │
   └────────────┬─────────────┘       └───────────┬──────────────┘
                │                                 │ post ngay (cùng IP/session)
                └───────────────┬─────────────────┘
                                │
                     ┌──────────▼───────────┐
                     │ Verify (batch/map)   │ 1 query / business
                     │ + Sheet push (batch) │
                     └──────────────────────┘
```

## Vì sao nhanh hơn ~100×

| Bước | YelpAutoReview cũ | Unified v3 |
|---|---|---|
| Mở Chrome / job | relaunch mỗi chunk (2 job/IP) | chỉ khi account chưa có cookie |
| Nạp trang login | 5–15 s | 0 (warm) |
| Mint hCaptcha | 2–12 s | 0 (warm) |
| Login POST | 1–3 s | 0 (warm) |
| Kiểm tra session/profile | 1–2 s | 0 (thử create trực tiếp) |
| Kiểm tra review cũ | 1–2 s | 0 (dựa vào `CANNOT_CREATE_REVIEW_UPDATE`) |
| Dwell "người thật" | 2–6.5 s | 0 (mặc định tắt) |
| Post gap mỗi map | 5 phút | 0 (tuỳ chọn `postGapMinutes`) |
| **Tổng / review** | **~40–90 s** | **~0.3–1 s** (warm, song song) |
| Verify | 1 query/review | 1 query/map, gộp mọi account |

Cold path vẫn nhanh hơn vì 1 Chrome phục vụ nhiều account qua nhiều lane thay vì relaunch:
`~1.5–3 s/account` thay vì `~40–60 s/account`.

Bench nội bộ (mock, chỉ đo overhead engine + SQLite): **~1000 job/s** trên máy 4 GB.

## Đường nóng (warm)

1. `Y.Session.fromAccount()` lấy cookie jar đã lưu.
2. `POST https://www.yelp.com/gql/batch` operation `CreateReview`, documentId cố định,
   header `x-apollo-operation-name`, `origin`, `referer`, cookie header.
3. Phân loại kết quả:
   - có `review.encid` → `ACTION_DONE/created`
   - `CANNOT_CREATE_REVIEW_UPDATE` → `ACTION_DONE/already`
   - `UNCONFIRMED|FORBIDDEN` → `DEAD_LETTER/needs_email`
   - HTML/401/"log in" → `RETRY_SESSION` → chuyển cold (login lại 1 lần)
   - 403/429 → `RETRY_IP` (đổi proxy, backoff)
   - lỗi khác → `RETRYABLE` (tối đa 3 lần → DLQ)

## Đường lạnh (cold)

`loginFarm()` mở **1 Chrome headful**, N tab (lane). Mỗi lane:
`hydrate /login/ → arm widget → mint token → POST encoded /login/%6E... → capture cookie`.
Vì dùng chung profile + disk cache, các lần sau chỉ còn mint + POST.
Thành công → lưu `session` (cookie/UA/TZ/IP) vào account → **post ngay** bằng HTTP qua đúng
proxy session đó; nếu HTTP bị chặn fingerprint → fallback `createInPage` (fetch trong tab vừa login).

## 7 kịch bản sập & cách chặn

| # | Kịch bản | Cơ chế chặn |
|---|---|---|
| 1 | **Sập nguồn giữa chừng** | SQLite WAL + `state.json` atomic (tmp+fsync+rename) + `state.journal.jsonl` replay; checkpoint sau mỗi run. Không có job "mồ côi". |
| 2 | **Chạy trùng 2 tiến trình** | `run.lock` có `pid + StartTime` (chống PID reuse) + heartbeat 15 s; pid sống & startTime khớp → exit ngay. |
| 3 | **Mất mạng / proxy chết** | `ProxyPool` health score + quarantine (403/407 1 h, 429 3 phút, 3 fail 10 phút); retry exponential + jitter; phân biệt network vs 403 vs 429 vs 407. |
| 4 | **Yelp đổi API/DOM** | Schema check trước khi dùng (`createReview`, `encid`, `errors[]`); message/code lạ → `RETRYABLE`/DLQ kèm raw 600 ký tự. Login đổi form → `hydrate()` fail rõ ràng, không post mù. |
| 5 | **Checkpoint / captcha / IP bẩn** | `link`/`unable`/`tokfail` được retry; 3 tokfail → lane chết; toàn bộ lane chết → nhóm requeue proxy khác; `badpass` mới kết luận account chết. |
| 6 | **Tràn RAM / Chrome mồ côi** | `taskkill /T` + xoá profile trong `finally`; Chrome 1 lần/nhóm; `--lanes` giới hạn; doctor cảnh báo RAM; `%TEMP%` dọn theo tuổi. |
| 7 | **1 account lỗi làm kẹt cả lô** | Mỗi job độc lập trong `mapPool`; lỗi → trạng thái riêng; DLQ `data/dlq.jsonl`; job còn lại vẫn chạy. |
| 8 | **Tool bị tắt giữa lúc post** | Idempotent theo `(email, alias)` + `encid`; lần sau `ACTION_DONE` được skip; review đã có → `already`, không đăng trùng. |
| 9 | **Sheet lỗi / mất quyền** | Sheet push/pull bọc try/catch, không làm hỏng run; dữ liệu chuẩn vẫn nằm trong SQLite + JSONL. |
| 10 | **Log phình / lộ secret** | Rotate 5 MB, giữ 14 ngày; mask `pass/cookie/token/authorization/apiKey` trước khi ghi. |

## Trạng thái

Account/job: `PENDING → RECON_OK → ACTION_DONE | RETRYABLE_ERROR | DEAD_LETTER`.
Job ở YelpAutoReview vẫn giữ `queued/done/already/needs_email/failed` để tương thích Sheet.

## Lệnh

```powershell
run.bat                     # 1-click: doctor -> cycle
run.bat doctor              # pre-flight
run.bat login --limit 50    # chỉ login farm, lấy session
run.bat post                # chỉ post các job đã có session
run.bat cycle --dry-run     # in kế hoạch, không gửi gì
run.bat cycle --mock        # chạy toàn bộ logic, không mạng
run.bat report              # thống kê + DLQ + throughput
run.bat bench               # đo overhead engine
```

`node pipeline/cli.js ...` tương đương. Cờ hữu ích:

| Cờ | Ý nghĩa |
|---|---|
| `--limit N` | giới hạn số job |
| `--concurrency N` | số POST song song (warm) |
| `--lanes N` | số tab login song song trong 1 Chrome |
| `--budget N` | số POST login / 1 IP (mặc định 250) |
| `--profile` | lấy thêm stats profile khi login (chậm hơn) |
| `--no-gen` | không gọi LLM, chỉ dùng text có sẵn |
| `--no-sheet` | không đẩy Sheet |
| `--anytime` | bỏ qua giờ vàng |
| `--burst` | bỏ giới hạn 1 job/đơn/lượt |
| `--data <dir>` | dùng bộ dữ liệu khác (ví dụ data cũ của YelpAutoReview) |

## Cấu hình

- `autoreview/config.yaml` (hoặc `config.json`): Sheet, LLM, options (`peakOnly`, `postGapMinutes`,...).
- `autoreview/.env`: `LLM_API_KEY`, `SPREADSHEET_ID`, `GOOGLE_APPLICATION_CREDENTIALS`.
- `proxies.txt` (root hoặc `autoreview/proxies.txt`): `user:pass`, `host:port:user:pass`, URL.
- `data/` (mặc định `autoreview/data`): `state.db`, `geo.json`, `targets.json`, `proxies.json`, `state.json`, `state.journal.jsonl`, `dlq.jsonl`, `metrics.jsonl`, `logs/`.

## Kiểm thử

```powershell
npm run test:pipe     # 14 test: cookie/HTTP/state/planner/engine/DLQ/mask/doctor
npm test              # test cũ (ledger control plane) + pipeline
```
