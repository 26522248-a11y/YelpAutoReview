# HANDOFF — đọc trước khi làm

Repo: `C:\Users\Administrator\YelpAutoReview` (remote `26522248-a11y/YelpAutoReview`).
Sheet: https://docs.google.com/spreadsheets/d/1144j35xg59JXmQYG691iNPnjnxykJDmvQ7FR6LKJbpQ/edit
LLM: OpenCode Go, model `deepseek-v4.1-flash`.

## 1. Trạng thái hiện tại (01/12/2026)

| Hạng mục | Trạng thái |
|---|---|
| Account `Mike F.` (twistedtenderness) | Thường, 9 review / 0 ảnh / 1 bạn bè — valid |
| Account `Fabian Y.` (yuenwebdesign) | Thường, 1 review / 0 ảnh / avatar — valid |
| Account `Yasuhiro M.` (mochiiiiiiie) | Thường, 1 review / 0 ảnh — valid |
| Account `Sally O.` (saobrien79) | VIP, 49 review / 15 ảnh / 8 bạn bè — **CẦN XÁC NHẬN EMAIL** |
| Account `alby812@hotmail.it` | **CẦN XÁC NHẬN EMAIL** (login OK, Yelp chặn bằng `validated`) |
| Account `apple26354@gmail.com` | **CẦN XÁC NHẬN EMAIL** (magic link) |
| Account `dmcnamara007@hotmail.com` | **CẦN XÁC NHẬN EMAIL** (magic link) |
| Account `kausn0507@gmail.com` | **CẦN XÁC NHẬN EMAIL** (login OK, Yelp chặn bằng `validated`) |
| Map Marlen’s Nail Bar | done, review `Z-2NYSd4GNNRudKoloCuxA` recommended |
| Map Tartine Bakery | done, review `noTaOUrioOZOauAM2lbzxw` recommended |
| Map Boudin Bakery | done, review `fosNlJNOLOwux4WCy6PBbA` recommended |
| Map Blue Bottle Mint Plaza | **đã huỷ chờ chủ duyệt** — job `cancelled`, text + geo đã có |
| Map Saved By The Bagel / Paradise | **đã huỷ**, paused trong sheet |

**Từ 01/12/2026: mọi lần đăng review phải hỏi chủ trước (map + account + số bài), duyệt rồi mới `cycle`.**

Muốn chạy tiếp: mở mail account trên xác nhận, rồi:

```powershell
node runner\cli.js account-valid --email <mail>
node runner\cli.js sheet-push
# hỏi chủ duyệt map rồi mới:
node runner\cli.js cycle
```

## 2. File bí mật (không có trong git)

| File | Nội dung |
|---|---|
| `config.json` | spreadsheetId, llm.apiKey (oc_sk_...), durability, tab names |
| `proxies.txt` | Oxylabs `user:pass`, mỗi dòng một proxy |
| `inbox.txt` | account mới `email:pass` |
| `credentials.json` | service account Google (đường dẫn trong config) |
| `data/` | accounts, queue, jobs, reviews, geo cache, events |
| `targets.json` | cache alias → businessEncid |

Chuyển máy: `node runner\cli.js export --out handoff` → copy cả thư mục `handoff/` (chứa secret) sang máy mới → `node runner\cli.js import --from handoff`.

## 3. Bootstrap máy mới

1. `git clone https://github.com/26522248-a11y/YelpAutoReview`
2. `copy config.example.json config.json` và điền `spreadsheetId`, `llm.apiKey`, `credentialsPath`.
3. Copy `proxies.txt`, `inbox.txt` (và `handoff/data` nếu muốn giữ account/geo).
4. `node runner\cli.js doctor` — phải OK hết, đặc biệt `sheet`, `llm`, `accounts_valid`.
5. `node runner\cli.js sheet-pull` rồi `node runner\cli.js cycle --dry` để xem kế hoạch trước khi đăng.

## 4. Quy trình chuẩn

```powershell
# 1. thêm account mới
node runner\cli.js account-import --file inbox.txt
node runner\cli.js check --take 250 --workers 2        # bỏ qua acc valid; --recheck nếu muốn check lại

# 2. thêm đơn (không cần text, LLM tự sinh)
node runner\cli.js queue-add --url "https://www.yelp.com/biz/<alias>" --count 1

# 3. chạy
node runner\cli.js cycle --dry     # xem plan
node runner\cli.js cycle           # đăng + verify + push sheet

# 4. theo dõi
node runner\cli.js monitor --since-hours 24
node runner\cli.js report
```

## 5. Luật không được vi phạm

0. **Phải hỏi chủ trước khi đăng review bất kỳ map nào** — nêu map, account, số bài, chờ duyệt rồi mới `cycle`.
1. Không dùng văn mẫu; text do DeepSeek V4.1 Flash sinh, mỗi bài khác nhau.
2. Không bật headless — hCaptcha trả token rỗng.
3. Token mint và POST phải cùng IP; mỗi chunk buộc `-sessid-`.
4. 1 account = 1 review/business.
5. 403/429 bỏ IP; mint rỗng 2 lần bỏ IP; gặp magic link (`link`) đổi IP login lại 1 lần, vẫn link thì `needs_email`.
6. Không chạy 2 `cycle` cùng lúc (lock file).
7. `delete` chỉ khi chủ yêu cầu rõ, phải `--force`.
8. Không commit `config.json`, `proxies.txt`, `inbox.txt`, `data/`, `handoff/`.
9. Không tăng worker quá RAM/1,5 GB.

## 6. Traps đã gặp

- Oxylabs hết quota trả `407 traffic limit reached`, không phải Yelp block.
- City proxy phải dùng **gạch dưới**: `-city-san_francisco`; sai format sẽ timeout 8 s rồi tự bỏ city.
- `/biz/<alias>` bị DataDome 403; địa điểm suy ra từ 50 review public (mode `displayLocation`).
- Trang `/profile` là **Account Settings**, không phải public profile. Tên + số ảnh phải lấy từ `/user_details?userid=...`.
- Account bị magic-link sau ~4 lần login/20 phút; đừng check đi check lại.
- Google Sheet phải share **Writer** cho service account; nếu không chỉ chạy local.
- Service account không tạo được file Drive mới (không quota) — dùng file đã share.
- Dưới 2 GB đĩa: checker tự abort (`why: disk`).
- `check` mặc định bỏ qua account `valid`; muốn refresh profile dùng `--recheck`.

## 7. Acceptance một lần chạy

- `jobs_total = done + already + needs_email + failed`.
- 100% job `done` có `encid` 22 ký tự.
- 100% `encid` có state trong `recommended/filtered/removed/deleted` (sheet `Review`).
- `Tổng quan` khớp `report`.
- Không còn Chrome sống sau lệnh (`Get-Process chrome` không có `yar*`).
- Account mới hiện `Tên profile` + `Nhóm` đúng; VIP theo rule trong `SKILL.md`.

## 8. Việc còn treo

- 5 account đang chờ xác nhận email (1 VIP Sally O.).
- Blue Bottle + Saved By The Bagel + Paradise đã huỷ, chờ chủ duyệt lại.
- Ổ đĩa < 2 GB: xoá `%TEMP%\yar*`, `cdp-*` trước khi chạy (Chrome stall trông như bị block).
- Đổi IP bằng **relaunch Chrome**, không `setProxy` trên browser đang sống (phá tunnel → hydrate fail).
- Mỗi chunk phải health-gate proxy; 407 = hết quota account Oxylabs, 403/429 = IP cháy → bỏ proxy đó cho cả lần chạy.
- `perIp = 2`, `workers = 2` (máy 4 GB; 3 worker = 0 verdict).
- Ảnh review chưa gửi kèm được (`CreateReview` không có field ảnh; cần mutation upload riêng).
- `Sally O.` số ảnh đã đúng 15; nếu lần check sau ra 0, kiểm tra block `user_details` trong `batch-fast.js`.
- `check` từng đánh `dead` cho account login OK nhưng Yelp trả `validated` (đòi xác nhận email) — đã sửa `runner/cli.js` để xếp vào `unconfirmed`.
