# SETUP — máy mới

## 0. Cần có

- Windows 10/11, Node >= 22, Chrome mặc định.
- Trống >= 2 GB, RAM: 1 worker / 1,5 GB (4 GB -> `--workers 1`).
- Proxy Oxylabs `user:pass`, account Yelp `email:pass`.
- File `credentials.json` của service account đã share quyền writer vào file Sheet đích.

## 1. Clone

```powershell
git clone https://github.com/26522248-a11y/YelpAutoReview C:\YelpAutoReview
cd C:\YelpAutoReview
copy config.example.json config.json
node --check runner\cli.js
node runner\cli.js doctor
```

Sửa `config.json`:

- `spreadsheetId`: ID file Google Sheet (lấy giữa `/d/` và `/edit`).
- `credentialsPath`: đường dẫn `credentials.json`.
- `llm.apiKey`: OpenCode Go key (`oc_sk_...`). API tự gửi header `x-opencode-session`. `llm.baseUrl` giữ `https://opencode.ai/inference/go/openai/v1/chat/completions`, `llm.model` = `deepseek-v4.1-flash`.
- `durability`: `timeVisited` (true), `dwellMin`/`dwellMax` giây.
- `shareEmail`: email chủ (tuỳ chọn).
- Tab: giữ mặc định (`Tổng quan`, `Map`, `Tài khoản`, `Phân phối`, `Review`, `Nhật ký`).

## 2. File bí mật

`proxies.txt`:

```
customer-resi_xxx-cc-us:pass
```

`inbox.txt` (account cần check):

```
email:pass
```

Không commit 2 file này.

## 3. Sheet

```powershell
node runner/cli.js sheet-init
```

Tạo 6 tab (`Tổng quan`, `Map`, `Tài khoản`, `Phân phối`, `Review`, `Nhật ký`) + header. File phải để quyền Writer cho service account hoặc "ai có link".

## 4. Nạp và check account

```powershell
node runner/cli.js account-import --file inbox.txt
node runner/cli.js check --take 250 --workers 2
```

Kết quả vào `data/accounts.jsonl` và tab `Tài khoản`.
Chỉ account `valid` mới được dùng để đăng.

Kiểm tra: `node runner/cli.js report` phải thấy `accounts.valid > 0`.

## 5. Đơn đầu tiên

```powershell
node runner/cli.js queue-add --url "https://www.yelp.com/biz/<alias>" --text "nội dung" --count 1
node runner/cli.js cycle --dry
```

`--dry` chỉ plan, không đăng. Khi plan đúng (1 job, status `planned`):

```powershell
node runner/cli.js cycle
```

## 6. Kiểm tra kết quả

- `data/jobs.jsonl`, `data/reviews.jsonl`
- Tab `Review`: `state = recommended`
- Tab `Tổng quan`: `reviews_recommended` tăng

Xong khi `job.status = done`, review có `encid` và `state = recommended`.

## 7. Lỗi thường gặp

| Hiện tượng | Xử lý |
|---|---|
| `gate err: proxy 407` / traffic limit | nạp quota Oxylabs |
| `no_account` | import/check thêm account |
| `needs_email` | mở mail xác nhận, đánh dấu account `valid` lại |
| `CANNOT_CREATE_REVIEW_UPDATE` | account đã review biz, chọn account khác |
| sheet 403 | share file cho `client_email` trong credentials với quyền Writer |
| Chrome không mở | `$env:CHROME = "đường dẫn chrome.exe"` |

## 8. Chạy định kỳ

Task Scheduler, mỗi 30 phút:

```
powershell -NoProfile -ExecutionPolicy Bypass -Command "cd C:\YelpAutoReview; node runner\cli.js cycle; node runner\cli.js monitor"
```

## 9. Không làm

- Không bật headless.
- Không commit `config.json`, `proxies.txt`, `inbox.txt`, `data/`.
- Không dùng account đã review cùng business.
- Không tăng worker quá RAM/1,5 GB.
