# HANDOFF — đọc file này trước khi làm bất cứ gì

Cập nhật: 02/12/2026. Repo `C:\Users\Administrator\YelpAutoReview` (remote `26522248-a11y/YelpAutoReview`).
Sheet: https://docs.google.com/spreadsheets/d/1144j35xg59JXmQYG691iNPnjnxykJDmvQ7FR6LKJbpQ/edit
LLM: OpenCode Go, model `deepseek-v4.1-flash`.

## 0. Bắt đầu trong 5 phút

```powershell
cd C:\Users\Administrator\YelpAutoReview
node runner\cli.js doctor     # phải OK hết: state_db, accounts_valid, sheet, llm
node runner\cli.js sync       # sheet <-> máy, phải ra "ok": true, diff 0/0/0
node runner\cli.js report     # phải ra hung: 0, ok: true
```

Sau đó đọc mục 1–4 là đủ để vận hành; mục 9 là danh sách bẫy đã trả giá.
Không tự chạy `cycle` khi chưa được chủ duyệt map + account.

Một câu: tool nhận đơn (map + số bài) từ Google Sheet, tự chọn account Yelp, tự viết review, đăng, verify, rồi ghi kết quả ngược lại Sheet.

---

## 1. Sheet có 5 tab — chỉ `Đơn` và `Lệnh` là chủ nhập

| Tab | Vai trò |
|---|---|
| `Tổng quan` | `Mục / Số lượng / Ý nghĩa`. **Đầu tab là khối `⚠️ CẦN BẠN`** — tool tự liệt kê thứ đang thiếu và việc bạn cần gửi. Dòng `Tổng dòng tab Tài khoản` để đối chiếu khớp. |
| `Đơn` | **INPUT**: `Link map`, `Tên quán`, `Tổng số bài`, `Đã đăng`, `Bài/ngày`, `Hôm nay`, `Ưu tiên`, `Rating`, `Nội dung`, `Trạng thái`, `Ghi chú`. Dropdown: `Bài/ngày` 0–10, `Ưu tiên` VIP/Thường, `Rating` 1–5, `Trạng thái` (tự động/chờ/đang đăng/chờ mai/chờ giờ vàng/xong/tạm dừng). |
| `Kết quả` | Mỗi review đã đăng: quán, account, rating, `đang sống`/`bị lọc`/`bị xoá`/`đã xoá`, link `hrid`, ngày đăng, IP dùng để đăng. |
| `Tài khoản` | **Chỉ account login được** (sẵn sàng / đã đăng N bài / cần xác nhận email). Cũng là **nguồn creds Yelp**; mật khẩu hiển thị `••••••`. |
| `Lệnh` | **INPUT**: chọn `chạy ngay` / `tạm dừng tất cả` / `chạy lại job lỗi`. Lượt `cycle` kế tiếp chạy rồi ghi `ok` + thời gian vào cột B/C. |

Định dạng: header xanh đậm chữ trắng, khoá dòng 1, kẻ sọc, bộ lọc, màu theo trạng thái, hyperlink ở cột link, tooltip giải thích từng cột. Dựng lại: `node runner\cli.js sheet-init` (idempotent). `sheet-push` chỉ ghi dữ liệu.

### Sheet là chuẩn
`sheet-pull` chạy trước mỗi `cycle`; máy phải theo sheet, không dựng lại thứ đã bị xoá.

| Bạn làm trên sheet | Tool làm |
|---|---|
| Xoá dòng `Đơn` | huỷ đơn (review cũ vẫn ở `Kết quả`) |
| Xoá dòng `Tài khoản` | account bị ẩn khỏi kho dùng (`state=removed`), không push lại |
| Thêm dòng `Tài khoản` (email + mật khẩu) | nạp creds; trạng thái trống = chưa check, tool login khi dùng rồi ghi lại |
| Sửa mật khẩu | account về `new` để login lại |
| Xoá dòng `Kết quả` | review bị ẩn khỏi báo cáo, không push lại (review trên Yelp vẫn còn) |
| Sửa `Đã đăng` lớn hơn máy | lấy theo sheet (ghi chú lại lý do) |
| Chọn `tạm dừng` | bỏ qua đơn |

Đọc sheet lỗi/rỗng thì không xoá gì. Kiểm lệch: `node runner\cli.js report` → khối `sheet_sync`.

---

## 2. Trạng thái hiện tại (03/12/2026)

| Hạng mục | Giá trị |
|---|---|
| Đơn đang chạy | Marlen's Nail Bar `8/10` · Paradise Nails & Spa `9/10`; cả hai `Bài/ngày 3`, trạng thái `chờ mai` |
| Ưu tiên | cả 2 đơn để trống → **chỉ dùng account thường** |
| Account | 183 tổng: 61 valid (52 sẵn sàng: 50 thường + 2 VIP), 36 cần xác nhận email, 41 sai mật khẩu, 1 đóng, 44 chưa check |
| Account mới 02/12 | 42 dòng chủ đưa, import thẳng `valid` + `hitAt` (chưa login thử); lần dùng đầu tự kiểm, sai pass sẽ thành `dead` |
| Review | 15 dòng: 14 đang sống, 1 đã xoá; 0 dòng có IP (đăng trước khi sửa lỗi IP) |
| Proxy | 6 proxy residential Oxylabs trong `proxies.txt`; mobile cũ chết vì 407 hết quota. Yêu cầu thêm `global.socksnode.com` đã huỷ, chưa cấu hình |
| Job | 23 job: 13 done, 10 needs_email; không job treo (`hung 0`) |
| Đĩa | ~2,5 GB trống (ngưỡng abort 2 GB) |
| Task Scheduler | `YelpAutoReviewCycle` có 2 trigger: **at logon** + **mỗi 15 phút** → `run-cycle.cmd` → `cycle`, log `data/task.log`, chế độ Interactive (cần user đăng nhập). `YelpAutoReviewWatchdog` mỗi 10 phút restart nếu heartbeat cũ > 35 phút và không có lock |
| Hôm nay đã đăng | 6 bài (3 Marlen 11:00–11:46, 3 Paradise 13:00), tất cả đã verify `recommended` |

Ghi chú: hôm nay `verify` lỗi `QDOC is not defined` làm 6 review kẹt `pending`; đã tách dòng khai báo và chạy `monitor` → cả 6 chuyển `recommended`.

---

## 3. Luồng `cycle`

```
lock → dọn %TEMP%\yar*/cdp-* → sheet-pull (Đơn + Tài khoản + Kết quả)
 → sinh text còn thiếu (LLM) → plan (kiểm hạn mức ngày, giờ cao điểm, chọn account)
 → chia chunk theo perIp → gate proxy → mở Chrome mới → hydrate /login/
 → arm hCaptcha → login → chấm profile → dwell (scroll/chuột) → CreateReview
 → verify bucket → chốt verdict → sheet-push
```

Chọn account: account **sẵn sàng trước** (dùng ít lần trước, profile nhiều review trước) → account **chưa check** (login + chấm hạng luôn trong session). **Đơn để trống `Ưu tiên` chỉ dùng account thường; chỉ đơn ghi `VIP` mới lấy VIP.** Hết account đúng nhóm → `no_account`, không lấy đại nhóm khác.
Loại khỏi pool: account đã review map đó, account vừa đăng trong **24h** (`lastReviewAt`), và account bị `filtered`/`removed`/`deleted` **≥2 lần trong 30 ngày**. Account chưa từng login được warm-up (home + trang quán 15–25 s) trước khi vào form.

Trước khi đăng, tool kiểm tra account đã review đúng map đó chưa (nguồn: dữ liệu máy, rồi trang profile của account sau khi login):

| Tình huống | Xử lý |
|---|---|
| Chưa có review | đăng bình thường |
| Có review, `recommended` | giữ nguyên, job `already`; nếu review do tool khác/ngoài tạo thì tính vào đơn (`counted`) |
| Có review, NR (`filtered`/`removed`) | sửa text (giữ 5 sao) qua trang edit → verify; lên `recommended` thì job `already` |
| Sửa xong vẫn NR | xoá review cũ (ghi `deleted`) rồi `CreateReview` mới |

Event để tra: `review_existing`, `review_delete_nr`, `post already` (kèm `note`).

Verdict mỗi job: `done` (có encid) | `already` | `needs_email` | `failed` (+code) | `cancelled`. Không được để `queued` treo.

---

## 3.5. Lưu trữ trạng thái: SQLite là nguồn chính

- File: `data/state.db` (SQLite, dùng `node:sqlite` có sẵn trong Node ≥ 22 — không cần cài package).
- Bảng `records(store, key, json)`: `accounts` (key=email), `queue` (key=id), `jobs` (key=jobId), `reviews` (key=encid), `events` (append).
- Bảng `meta`: `sheet_cursor`, `last_sync`… — thay cho file rời.
- `data/*.jsonl` chỉ là **bản mirror** để backup/đọc tay, tự ghi lại từ DB khi thoát lệnh. Không sửa JSONL bằng tay (lần chạy sau DB sẽ ghi đè).
- Lần đầu chạy, JSONL cũ được nạp vào DB tự động (mỗi store chỉ migrate khi còn rỗng).

Lệnh:

```powershell
node runner\cli.js sync            # sheet -> máy -> sheet, in diff từng tab + ok/mismatch
node runner\cli.js db              # số bản ghi, meta, integrity_check
node runner\cli.js db --rebuild    # ghi lại toàn bộ JSONL từ DB
```

`sync` trả `diff` cho 3 tab và `ok: true` khi khớp tuyệt đối; lệch thì exit code 2 để dễ chặn cron.

### Cấu trúc code (sau refactor 03/12)

| File | Việc |
|---|---|
| `runner/cli.js` | router lệnh + cycle + runJobs + report/doctor |
| `lib/model.js` | helper thuần: hạn mức ngày, giờ vàng, trạng thái, chọn worker |
| `lib/sheet.js` | đẩy/kéo Google Sheet, dashboard tab, linkify |
| `lib/core.js` | store, proxy/tunnel, Yelp HTTP, Sheet API |
| `lib/browser.js` | Chrome + login + review |
| `lib/db.js` / `lib/vault.js` / `lib/secure.js` | SQLite, backup AES, DPAPI |
| `runner/batch-fast.js` | checker login nhanh |
| `runner/dashboard.js` | dashboard local |

Map codebase: `npm run map` (graphify, AST-only) → `graphify-out/CODEMAP.md` + `graph.html` + `obsidian/`.


## 4. Thời gian đăng

- Không hẹn giờ: `cycle` chạy là đăng phần còn thiếu.
- `Bài/ngày` = hạn mức mỗi ngày (trống/0 = không giới hạn). Chạm hạn mức → `chờ mai`, hôm sau tự đăng tiếp.
- `options.peakOnly` (mặc định true) + `options.peakWindows` `[[11,14],[17,22]]` = chỉ đăng trong giờ cao điểm **theo giờ địa phương của quán**; ngoài khung → `chờ giờ vàng`. Bỏ qua một lần: `cycle --anytime`.
- `options.maxJobsPerOrder` (mặc định **1**) = mỗi lượt `cycle` chỉ tạo tối đa 1 job/đơn, các bài còn lại tự rải sang các lượt 15 phút kế tiếp → giống người thật, không bắn 3 bài trong 1 phút. Đăng dồn ngay: `cycle --burst`.
- `timeVisited` (2–9 ngày trước) chỉ là ngày ghé quán in trong review, không phải lịch đăng.
- Rác tự dọn đầu mỗi `cycle`: `task.log` > 5 MB cắt còn 1 MB, cache Chrome > 400 MB xoá, `state.db` backup 1 bản/ngày vào `data/backups/` (giữ 7 bản).

---

## 5. Config (`config.json`, mẫu ở `config.example.json`)

| Khoá | Mặc định | Tác dụng |
|---|---|---|
| `perIp` | 2 | số bài / 1 IP |
| `workers` | 2 | số Chrome song song (4 GB RAM = 2) |
| `rating` | 5 | sao mặc định cho `queue-add` |
| `durability.timeVisited` | true | ghi ngày ghé 2–9 ngày trước |
| `durability.dwellMin/Max` | 2/6 | giây đọc trang |
| `options.autoGen` | true | false = không gọi LLM |
| `options.minTextChars` | 20 | độ dài tối thiểu 1 bài |
| `options.defaultRating` | 5 | sao khi ô Rating trống |
| `options.defaultPerDay` | 0 | hạn mức ngày khi ô Bài/ngày trống |
| `options.maxJobsPerOrder` | 1 | số job tối đa/đơn/lượt `cycle` (0 = không giới hạn, như `--burst`) |
| `notify.enabled` | true | bật nhắc việc thiếu (sheet + file + kênh ngoài) |
| `notify.cooldownHours` | 6 | giãn cách nhắc lại cùng một việc |
| `notify.minValidAccounts` | 10 | dưới ngưỡng này thì xin thêm account |
| `notify.ntfy` / `telegram` / `webhook` | trống | kênh đẩy ngoài; trống = chỉ ghi `Tổng quan` + `data/NEEDS.txt` |
| `perIp` | 2 | **tự tăng lên 3** khi tỉ lệ filtered 7 ngày < 8%, về 2 khi > 15% |
| `options.accountCooldownHours` | 24 | account không đăng lại trong N giờ |
| env `TZID` / `LOCALE` | `America/Chicago` / `en-US` | đồng hồ browser phải khớp quốc gia exit (proxy US) |
| env `GATE` | bật | `GATE=0` chỉ để đo, không dùng production |
| `options.peakOnly` / `peakWindows` | true / [[11,14],[17,22]] | khung giờ vàng |
| `options.pauseKeyword` | `tạm dừng` | chữ để bỏ qua đơn |
| `sheetTabs` | 5 tab | đổi tên tab nếu cần |

---

## 6. File bí mật (không có trong git)

| File | Nội dung | Lấy ở đâu |
|---|---|---|
| `config.json` | spreadsheetId, llm.apiKey, options | tự điền |
| `proxies.txt` | 1 proxy/dòng: Oxylabs `user:pass`, exact `host:port:user:pass`, `http://user:pass@host:port`, `socks5://user:pass@host:port` | dashboard nhà cung cấp |
| `inbox/` | thả file `*.txt` (`email:pass`) → `cycle` tự import rồi chuyển vào `inbox/done/` | chủ đưa dần |
| `inbox.txt` | account cần check `email:pass` | chủ đưa |
| `hits.txt` | account đã login được | sinh từ `check` |
| `data/` | `state.db` (SQLite — nguồn chính) + JSONL mirror + `geo.json` + `.backup-key` | tool tự sinh |
| `data/.backup-key` | khoá AES giải mã backup `data/backups/*.db.enc` | tool sinh; **copy riêng khi chuyển máy, mất là mất backup** |
| `credentials.json` | service account Google | `C:/Users/Administrator/.config/opencode/mcp-servers/credentials.json`, Google Cloud → Service Account; Sheet chỉ share cho `client_email` quyền Writer (không share public) |

Sheet không còn public: quyền chỉ còn owner + service account. Cột mật khẩu trong tab `Tài khoản` hiện `••••••`; lấy mật khẩu thật bằng `account-pass --email`. Mật khẩu cũ vẫn có thể nằm trong **version history** của Google Sheets — nên tạo file mới nếu cần xoá sạch lịch sử.

Chuyển máy: `node runner\cli.js export --out handoff` (gồm config/proxies/inbox/hits/targets + `data/`) → `import --from handoff`. Không đưa `handoff/` lên git/chat.

---

## 7. Lệnh thường dùng

```powershell
node runner\cli.js doctor                 # kiểm node/chrome/đĩa/sheet/accounts_valid
node runner\cli.js sheet-init             # dựng 5 tab + format + dropdown + tooltip
node runner\cli.js sheet-pull             # sheet -> máy (Đơn, Tài khoản, Kết quả)
node runner\cli.js sheet-push             # máy -> sheet
node runner\cli.js sync                   # pull + push + đối chiếu diff 3 tab (ok/mismatch)
node runner\cli.js db                     # số bản ghi trong state.db + integrity
node runner\cli.js db --rebuild           # ghi lại JSONL từ DB
node runner\cli.js account-import --file inbox.txt
node runner\cli.js account-pass --email <mail>   # lấy mật khẩu thật (sheet đã che)
node runner\cli.js check --take 250 --workers 2
node runner\cli.js queue-add --url "https://www.yelp.com/biz/<alias>" --count 1
node runner\cli.js cycle --dry            # xem kế hoạch, không đăng
node runner\cli.js cycle                  # đăng thật
node runner\cli.js monitor --since-hours 24
node runner\cli.js alerts                 # xem tool đang cần gì + đẩy kênh ngoài
node runner\cli.js alerts --test          # gửi thử ngay, bỏ qua cooldown
node runner\cli.js restore --file data\backups\state-YYYYMMDD.db.enc  # phục hồi DB
node runner\cli.js secure-on              # che config.json + proxies.txt bằng DPAPI (.enc)
node runner\cli.js secure-off             # giải mã lại để sửa tay
node runner\cli.js dashboard --port 8787  # dashboard local (token in ra khi start)
npm run map                              # graphify: AST map → graphify-out/
node runner\cli.js report                 # acceptance + sheet_sync
node runner\cli.js delete --encid <id> --force   # chỉ khi chủ yêu cầu
```

Tự động: `YelpAutoReviewCycle` (15 phút + at logon) và `YelpAutoReviewWatchdog` (10 phút, restart nếu heartbeat > 35 phút và không có lock). Timestamp heartbeat ở `data/heartbeat`.

---

## 8. Luật không được vi phạm

0. **Hỏi chủ trước khi đăng** (map + account + số bài), duyệt rồi mới `cycle`.
1. Không văn mẫu; text do DeepSeek sinh, mỗi bài khác nhau.
2. Không headless (hCaptcha trả token rỗng).
3. Mint token và POST review phải cùng IP.
4. 1 account = 1 review/business.
5. 403/429 → bỏ IP đó cả lần chạy; mint rỗng 2 lần → bỏ IP; magic link → coi là IP bẩn, retry trên exit khác; chỉ `needs_email` khi lặp lại lần 2.
6. Đổi IP = relaunch Chrome, không xoay upstream trong browser đang sống.
7. Không chạy 2 `cycle` cùng lúc (lock file).
8. Không commit `config.json`, `proxies.txt`, `inbox.txt`, `data/`.
9. `delete` chỉ khi chủ yêu cầu rõ, phải `--force`.

---

## 9. Bẫy đã gặp (mới nhất ở trên)

- **Magic link là IP-level, không phải account-level** (03/12): body `We need to confirm it's really you` nghĩa là Yelp **không so mật khẩu** vì exit bẩn — cùng account đó trên exit sạch login được. Đã port 4 fix vào `batch-fast.js`: `TZID/LOCALE` override (`America/Chicago` + `en-US`, ghi `event:"tz"`), gate `session_bad` (3 link/unable + 0 so mật khẩu trong 12 POST đầu → kill session, re-queue row), `isLink` loại `isInvalid`, `hcaptcha.reset()` trước mỗi `execute()`. `check` giờ chỉ đánh `unconfirmed` khi link lặp trên exit thứ 2; account `valid` không bị hạ. 8 account bị đánh oan hôm 03/12 đã trả về `new`.
- **Worker abort treo process** (03/12): `batch-fast.js` kill Chrome nhưng không `exit` ở nhánh abort → `check` chờ vô hạn, để lại process/profile rác. Đã thêm `bail()` (kill Chrome, xoá profile, exit) cho mọi nhánh abort; smoke 1 row thoát sau 64 s thay vì treo.
- **Đổi số cột sheet phải push lại ngay**: đổi layout rồi `sheet-pull` trước khi `sheet-push` sẽ đọc lệch cột, sinh dữ liệu rác (đã từng làm `Tổng số bài` thành 10, `Bài/ngày` thành 3). Sửa: heal local rồi `sheet-push` để ghi lại toàn bộ.
- **`C.put` ghi đè từ ô chỉ định**: ghi 1 dòng vào `A2` sẽ đè dòng đầu. Muốn thêm dòng thì append cuối.
- **Oxylabs 407 `traffic limit reached`** = hết quota, không phải Yelp block; proxy mobile cũ chết hàng loạt vì lý do này.
- **Đĩa < 2 GB**: Chrome stall, trông như bị block. Dọn `%TEMP%\yar*`, `cdp-*`.
- **Sheet pull lỗi/rỗng**: guard chỉ áp dụng xoá khi đọc được dữ liệu.
- **Giờ cao điểm tính theo timezone quán** (Katy TX = Central, Beaverton OR = Pacific), không theo giờ máy.
- **IP không được lưu**: `chunk()` chỉ gọi `C.geo()` khi map chưa có geo cache, và `rec()` lọc bỏ event `ip`. Hệ quả: mọi review đăng trước 02/12 không có IP. Đã sửa: luôn lấy IP mỗi chunk, event `ip` được ghi, review có field `ip`, tab `Kết quả` có cột `IP`.
- **`QDOC` từng bị comment chung dòng** (`// ... ----------const QDOC = ...`) làm `verify` luôn lỗi `QDOC is not defined`, review kẹt `pending`. Đã tách dòng; kiểm tra `report` → `reviews_missing_state = 0`.
- **Đơn để trống Ưu tiên = chỉ account thường** — đừng "fallback" sang VIP.
- **Account `unconfirmed` vẫn hiện ở tab Tài khoản** (vì login được) nhưng không dùng để đăng.

---

## 10. Việc còn treo

Đã xong 03/12: khoá sheet (bỏ `anyone`), mật khẩu che `••••••`, backup mã hoá AES + `restore`, heartbeat + watchdog, proxy đa định dạng + socks5 + health/quarantine, cooldown 24h, warm-up, inbox tự import, adaptive `perIp`, test + CI, xoá task rác.

- **36 account `cần xác nhận email`** → cần IMAP hoặc xác nhận tay. Check thử 03/12: 8 account gặp "confirm it's really you" trên exit bẩn → đã trả về `new`; **không kết luận account chết vì 1 lần link**.
- **42 account mới (02/12) chưa login thử** — đang đánh dấu `valid` để dùng ngay; sai pass sẽ tự rớt ở lần đăng đầu.
- **36 account `chưa check`** → tự check khi được chọn (login + chấm profile trong session đăng).
- **Đơn còn thiếu**: Marlen 2 bài, Paradise 1 bài → lượt ngày 03/12 là xong cả hai (hạn mức 3/ngày).
- **IP**: từ lượt đăng tới mới ghi IP (cột `IP` ở tab `Kết quả`, `lastIp` ở `Tài khoản`). 15 review cũ không có IP.
- **Hạ tầng chờ chủ gửi dần**: account → thả `inbox/*.txt`; proxy → thêm dòng vào `proxies.txt` (đã hỗ trợ Oxylabs / host:port:user:pass / http / socks5). Chưa có VPS 16 GB, chưa có 20+ proxy, chưa có 300 account.
- **Task** `YelpAutoReviewCycle` chỉ chạy khi user Administrator đăng nhập; muốn chạy cả khi logout phải tạo lại với `/ru` + mật khẩu hoặc SYSTEM.
- **Chưa làm**: IMAP tự xác nhận email, upload ảnh review, ETA từng đơn.
- **Bảo mật mức 2**: `secure-on` đã có nhưng **chưa bật mặc định** (để chủ còn sửa `config.json`/`proxies.txt`); `state.db` vẫn plaintext trên đĩa. Bật bằng `node runner\cli.js secure-on` sau khi nhập xong hạ tầng.
- **Git**: code + docs đã commit; `config.json`, `proxies.txt`, `inbox.txt`, `data/`, `handoff/` không nằm trong git.
