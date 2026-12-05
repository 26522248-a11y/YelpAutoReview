# SETUP — máy mới

## 0. Cần có

- Windows 10/11, Node >= 22 (máy hiện tại Node 24), Chrome mặc định.
- Trống >= 2 GB (máy hiện tại ~2,1 GB — sát ngưỡng), RAM: 1 worker / ~1,5 GB; 4 GB → 2 worker.
- Proxy Oxylabs `user:pass` (hoặc `host:port:user:pass`, `http://…`, `socks5://…`), account Yelp `email:pass`.
- File `credentials.json` của service account đã share quyền Writer vào file Sheet đích (không share public).

## 1. Clone

```powershell
git clone https://github.com/26522248-a11y/YelpAutoReview C:\YelpAutoReview
cd C:\YelpAutoReview
copy config.example.yaml config.yaml
copy .env.example .env
node --check runner\cli.js
node runner\cli.js doctor
```

Sửa `config.yaml` (cấu hình) và `.env` (bí mật):

- `spreadsheetId` (config.yaml) hoặc `SPREADSHEET_ID` (.env): ID file Google Sheet.
- `credentialsPath` (config.yaml) hoặc `GOOGLE_APPLICATION_CREDENTIALS` (.env): đường dẫn `credentials.json`.
- `LLM_API_KEY` (.env): OpenCode Go key (`oc_sk_...`). `llm.baseUrl` giữ `https://opencode.ai/inference/go/openai/v1/chat/completions`, `llm.model` = `claude-haiku-5-5` (model trong gói Go; model có reasoning nên để `maxTokens` ≥ 3000).
- `durability`: `timeVisited` (true), `dwellMin`/`dwellMax` giây.
- `options`: `autoGen` (false = không sinh text), `minTextChars` (20), `defaultRating` (5), `defaultPerDay` (0), `peakOnly` + `peakWindows` (`[[11,14],[17,22]]` giờ địa phương của quán), `pauseKeyword` (`tạm dừng`), `maxJobsPerOrder` (1), `accountCooldownHours` (24).
- `notify`: `enabled`, `cooldownHours` (6), `minValidAccounts` (10), `ntfy`/`telegram`/`webhook` (trống = chỉ ghi sheet + `data/NEEDS.txt`).
- `perIp` (2), `workers` (2 trên 4 GB), `rating` (5), `shareEmail` (tuỳ chọn).
- Tab: mặc định 5 tab (`Tổng quan`, `Đơn`, `Kết quả`, `Tài khoản`, `Lệnh`); đổi tên ở `sheetTabs` nếu muốn.

## 2. File bí mật

`proxies.txt` — 1 proxy/dòng, nhận cả 4 dạng:

```
customer-resi_xxx-cc-us:pass
1.2.3.4:8080:user:pass
http://user:pass@1.2.3.4:3128
socks5://user:pass@9.9.9.9:1080
```

`inbox/*.txt` hoặc `inbox.txt` (account cần check):

```
email:pass
```

Không commit 2 file này.

## 3. Sheet

```powershell
node runner/cli.js sheet-init
```

Tạo 5 tab (`Tổng quan`, `Đơn`, `Kết quả`, `Tài khoản`, `Lệnh`) + header. File **chỉ share Writer cho `client_email` trong credentials**; không bật "ai có link" vì tab `Tài khoản` chứa creds (dù đã che `••••••`).

## 4. Nạp và check account

```powershell
node runner/cli.js account-import --file inbox.txt
node runner/cli.js check --take 250 --workers 2
```

Kết quả vào `data/state.db` (và tab `Tài khoản`).
Chỉ account `valid` mới được dùng để đăng. Account gửi dần: thả file vào `inbox/` — `cycle` tự import.

Kiểm tra: `node runner/cli.js report` phải thấy `accounts.valid > 0`.

## 5. Đơn đầu tiên

```powershell
node runner/cli.js queue-add --url "https://www.yelp.com/biz/<alias>" --text "nội dung" --count 1
node runner/cli.js cycle --dry
```

`--dry` chỉ plan, không đăng (job ở `queued`, xoá sau khi xem nếu không muốn chạy lượt sau). Khi plan đúng:

```powershell
node runner/cli.js cycle
```

## 6. Kiểm tra kết quả

- `data/state.db` (bảng jobs/reviews/queue) hoặc JSONL mirror
- Tab `Kết quả`: dòng mới có `Trạng thái = đang sống`
- Tab `Tổng quan`: `Bài đang sống` tăng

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

Đã tạo sẵn 2 task Windows:

```
YelpAutoReviewCycle     -> run-cycle.cmd, at logon + mỗi 15 phút
YelpAutoReviewWatchdog  -> watchdog.ps1, mỗi 10 phút (restart nếu heartbeat > 35 phút)
```

```powershell
schtasks /query /tn "YelpAutoReviewCycle" /v /fo LIST
schtasks /change /tn "YelpAutoReviewCycle" /disable    # tạm dừng
```

Log: `data\task.log`, heartbeat `data\heartbeat`. Task chạy Interactive (cần user đăng nhập). Muốn tự đăng ngoài khung giờ: thêm `--anytime` trong `run-cycle.cmd`.

## 9. Không làm

- Không bật headless.
- Không commit `config.yaml`, `.env`, `proxies.txt`, `inbox.txt`, `data/`, `graphify-out/`.
- Không share Sheet public hoặc quyền `anyone`.
- Không dùng account đã review cùng business.
- Không tăng worker quá RAM/1,5 GB.

## 10. Graphify (map codebase)

Máy hiện tại đã cài sẵn all-users tại `C:\graphify` (Python 3.11 embeddable + graphify v1, đã thêm vào PATH máy). Máy mới:

```powershell
# tải python embeddable 3.11.9 + get-pip, giải nén vào C:\graphify\python
# sửa python311._pth: thêm "Lib\site-packages" và "import site"
C:\graphify\python\python.exe get-pip.py
C:\graphify\python\python.exe -m pip install --no-deps graphifyy networkx tree-sitter tree-sitter-javascript
# thêm C:\graphify\python và C:\graphify\python\Scripts vào PATH máy
```

Chạy map:

```powershell
npm run map
```

Output: `graphify-out/CODEMAP.md`, `GRAPH_REPORT.md`, `graph.html`, `graph.json`, `obsidian/`. Script chỉ map code (AST, không LLM); cluster dùng NetworkX vì không cài graspologic (tiết kiệm ổ).
