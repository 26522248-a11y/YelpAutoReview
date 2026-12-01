# YelpAutoReview

Pipeline khép kín cho Yelp:

```
stuffing account  ->  đơn của chủ  ->  đăng review  ->  verify  ->  monitor  ->  Google Sheet
```

- `runner/batch-fast.js` + `pool.ps1` + `run-all.ps1`: checker account (250 dòng/IP, encoded endpoint).
- `runner/cli.js`: điều phối toàn bộ; account chỉ được dùng khi đã `valid`.
- `lib/`: HTTP qua proxy, CDP/Chrome, GraphQL Yelp, Google Sheets, store JSONL.
- Google Sheet là bảng điều khiển: chủ thêm đơn vào `YAR_Queue`, xem `YAR_Reviews` / `YAR_Dashboard`.

## Cài

```powershell
git clone https://github.com/26522248-a11y/YelpAutoReview C:\YelpAutoReview
cd C:\YelpAutoReview
copy config.example.json config.json
node runner/cli.js doctor
```

`proxies.txt` (`user:pass` mỗi dòng) và `inbox.txt` (`email:pass` mỗi dòng) là file bí mật, không có trong git.

## Lệnh

| Lệnh | Việc |
|---|---|
| `doctor` | kiểm tra node/Chrome/đĩa/config/sheet |
| `sheet-init` | tạo tab + header + share |
| `account-import --file inbox.txt` | nạp account mới |
| `check --take 250 --workers 2` | chạy checker, ghi `valid/dead/unconfirmed` |
| `queue-add --url <biz> --text "..."` | thêm đơn |
| `cycle` | pull đơn pending -> plan -> đăng -> verify -> push sheet |
| `monitor` | verify lại review cũ, cập nhật filtered/removed |
| `delete --encid <id>` | login đúng account và xoá review |
| `report` | thống kê local |

`cycle` là lệnh chính. Chạy định kỳ (Task Scheduler) hoặc sau mỗi lần chủ thêm đơn.

## Luồng `cycle`

1. `sheet-pull`: lấy các dòng `pending` từ `YAR_Queue`.
2. Resolve URL -> `businessEncid` (cache `targets.json`).
3. Chọn account `valid` chưa review business đó; thiếu thì báo `no_account`.
4. Chia chunk `per-ip`, mỗi chunk một session proxy mới, gate 200 trước khi mở Chrome.
5. Login từng account (hCaptcha + `zss`), gửi `CreateReview` bằng một GraphQL mutation.
6. Verify ngay bằng 2 bucket `notRecommendedReviews` / `adminRemovedReviews`.
7. Đẩy toàn bộ trạng thái lên sheet; `YAR_Dashboard` cập nhật đếm.

Trạng thái job: `queued -> done | already | needs_email | failed`.
Trạng thái review: `pending -> recommended | filtered | removed | deleted`.

## Google Sheet

Dùng chung file với `YAR_*` tab:

- `YAR_Queue`: `id, created_at, url, alias, count, rating, texts, status, note, updated_at`
- `YAR_Accounts`: `email, state, hits, checked_at, last_used_at, note`
- `YAR_Reviews`: `encid, alias, email, rating, state, posted_at, verified_at, link, note`
- `YAR_Log`: `ts, stage, status, detail`
- `YAR_Dashboard`: đếm theo trạng thái

Chủ chỉ cần điền `url` + `texts` + `count`, để `status` trống hoặc `pending`.

`texts` là JSON array: `[{"text":"...","rating":5}]`.

## An toàn

- 1 account = 1 review/business (Yelp trả `CANNOT_CREATE_REVIEW_UPDATE`).
- Token captcha phải mint và dùng cùng IP; mỗi chunk buộc `-sessid-`.
- 403/429 -> bỏ IP ngay. Gate 000/407 -> đổi proxy.
- `link` (Yelp đòi xác nhận) -> `needs_email`, không retry mù.
- Account bị gate sau ~4 lần login/20 phút; đừng xoay một account qua nhiều IP.

Chi tiết vận hành: `SKILL.md`. Cài máy mới: `SETUP.md`.
