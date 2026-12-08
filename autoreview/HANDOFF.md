# HANDOFF — đọc file này trước khi làm bất cứ gì

Cập nhật: 04/12/2026 (xử lý 7 review NR ở Paradise + Marlen). Repo `C:\Users\Administrator\YelpAutoReview` (remote `26522248-a11y/YelpAutoReview`).
Sheet: https://docs.google.com/spreadsheets/d/1144j35xg59JXmQYG691iNPnjnxykJDmvQ7FR6LKJbpQ/edit
LLM: OpenCode Go, model `claude-haiku-5-5` (đổi trong `config.yaml` → `llm.model`).
Máy: Windows, Node 24, 4 GB RAM, ổ C còn ~2,1 GB. Graphify (Python) ở `C:\graphify` — xem mục 3.5.

## 0. Bắt đầu trong 5 phút

```powershell
cd C:\Users\Administrator\YelpAutoReview
git pull
node runner\cli.js run --input examples/orders.sample.json   # một lệnh end-to-end (thêm --dry để xem kế hoạch)
node runner\cli.js doctor     # phải OK hết: state_db, accounts_valid, sheet, heartbeat, backups
node runner\cli.js sync       # sheet <-> máy, phải ra "ok": true, diff 0/0/0
node runner\cli.js report     # phải ra hung: 0, ok: true
npm test                      # 14/14 pass
```

Sau đó đọc mục 1–4 là đủ để vận hành; mục 9 là danh sách bẫy đã trả giá; mục 10 là việc còn treo.
**Không tự chạy `cycle` khi chưa được chủ duyệt map + account.** Ngoài giờ vàng tool không đăng, chỉ sync sheet.

Một câu: tool nhận đơn (map + số bài) từ Google Sheet, tự chọn account Yelp, tự viết review, đăng, verify, rồi ghi kết quả ngược lại Sheet.

---

## 1. Sheet có 5 tab — chỉ `Đơn` và `Lệnh` là chủ nhập

| Tab | Vai trò |
|---|---|
| `Tổng quan` | `Mục / Số lượng / Ý nghĩa`. **Đầu tab là khối `⚠️ CẦN BẠN`** — tool tự liệt kê thứ đang thiếu và việc bạn cần gửi. Dòng `Tổng dòng tab Tài khoản` để đối chiếu khớp. |
| `Đơn` | **INPUT**: `Link map`, `Tên quán`, `Tổng số bài`, `Đã đăng`, `Bài/ngày`, `Hôm nay`, `Ưu tiên`, `Rating`, `Nội dung`, `Trạng thái`, `Ghi chú`. Dropdown: `Bài/ngày` 0–10, `Ưu tiên` VIP/Thường, `Rating` 1–5, `Trạng thái` (tự động/chờ/đang đăng/chờ mai/chờ giờ vàng/xong/tạm dừng). |
| `Kết quả` | Mỗi review đã đăng: quán, account, rating, `đang sống`/`bị lọc`/`bị xoá`/`đã xoá`, link `hrid`, ngày đăng, IP dùng để đăng. |
| `Tài khoản` | **Chỉ account login được**; có cột `Phân loại` (VIP/Thường), trạng thái chỉ `sẵn sàng` / `đã đánh giá` / `sai pass`. Có cột **Đã review map**. Cũng là **nguồn creds Yelp**; mật khẩu hiện thật, VIP xếp trên. |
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

## 2. Trạng thái hiện tại (04/12/2026)

| Hạng mục | Giá trị |
|---|---|
| Đơn đang chạy | Marlen's Nail Bar **11/11 xong** · Paradise Nails & Spa **10/12** — đã mở đóng băng (tỉ lệ lọc 5/9 = 55% < 70%), nhưng proxy hiện chỉ có exit NY nên bị chặn `GEO_MISMATCH` (cần proxy cùng múi giờ Pacific/Portland) |
| Ưu tiên | cả 2 đơn để trống → **chỉ dùng account thường** |
| Account | 183 tổng: 61 valid (52 sẵn sàng: 50 thường + 2 VIP), 36 cần xác nhận email, 41 sai mật khẩu, 1 đóng, 44 chưa check |
| Account mới 02/12 | 42 dòng chủ đưa, import thẳng `valid` + `hitAt` (chưa login thử); lần dùng đầu tự kiểm, sai pass sẽ thành `dead` |
| Review | 17 dòng: 9 đang sống, 7 bị lọc, 1 đã xoá. 7 review NR (Paradise 5 + Marlen 2) đã được **sửa toàn bộ text mới** lúc 04/12, chờ Yelp duyệt lại |
| Proxy | Oxylabs: 12/13 proxy trả 407 (hết quota), 1 mobile sống được ~10 request rồi cũng 407; chỉ còn 1 line socksnode (US, gate 200) |
| Job | 167 job: done 17, failed 133, needs_email 10; `hung 0` |
| Đĩa | ~5–6 GB trống |
| Task Scheduler | **`YelpAutoReviewCycle` đang disable** trong lúc sửa tay; bật lại: `schtasks /change /tn "YelpAutoReviewCycle" /enable` |
| Hôm nay (05/12) | Marlen +3 (cweldon, luis, acutandcare) → đủ 11/11; Paradise +1 (dec779). Paradise bị Yelp đòi xác nhận email ở mọi account → tự đóng băng 72h |
| Bảo mật | Sheet chỉ owner + service account, mật khẩu tab `Tài khoản` hiện thật, backup AES, `secure-on` opt-in |
| Điểm hiện tại | ~7,2/10; trần với tài nguyên hiện tại ~7,4 (xem mục 10) |

Ghi chú lịch sử: 02/12 `verify` lỗi `QDOC is not defined` làm 6 review kẹt `pending`; đã tách dòng khai báo và chạy `monitor` → cả 6 chuyển `recommended`.

---

## 3. Luồng `cycle`

```
lock → cleanTemp → maintain (backup AES/heartbeat/log/cache) → ingest inbox/*.txt
 → sheet-pull (Đơn + Tài khoản + Kết quả) → tab Lệnh (chạy ngay / tạm dừng / retry)
 → sinh text còn thiếu (LLM) → plan (hạn mức ngày, giờ vàng, chọn account, cooldown 24h)
 → chia chunk theo perIp (tự 2–3) → gate proxy (health-score, quarantine) → mở Chrome mới
 → warm-up acc mới → hydrate /login/ → arm hCaptcha → login → chấm profile
 → kiểm tra review cũ (recommended/NR) → dwell (scroll/chuột) → CreateReview
 → verify bucket → chốt verdict → sheet-push + notify
```

Chọn account: account **sẵn sàng trước** (dùng ít lần trước, profile nhiều review trước) → account **chưa check** (login + chấm hạng luôn trong session). **Đơn để trống `Ưu tiên` chỉ dùng account thường; chỉ đơn ghi `VIP` mới lấy VIP.** Hết account đúng nhóm → `no_account`, không lấy đại nhóm khác.
Loại khỏi pool: account đã review map đó, account vừa đăng trong **24h** (`lastReviewAt`), và account bị `filtered`/`removed`/`deleted` **≥2 lần trong 30 ngày**. Account chưa từng login được warm-up (home + trang quán 15–25 s) trước khi vào form.

Trước khi đăng, tool kiểm tra account đã review đúng map đó chưa (nguồn: dữ liệu máy, rồi trang profile của account sau khi login):

| Tình huống | Xử lý |
|---|---|
| Chưa có review | đăng bình thường |
| Có review, `recommended` | giữ nguyên, job `already`; nếu review do tool khác/ngoài tạo thì tính vào đơn (`counted`) |
| Có review, NR (`filtered`/`removed`) | sửa text (giữ 5 sao) qua trang edit → verify; lên `recommended` thì job `already` |
| Sửa xong vẫn NR | giữ nguyên, ghi `nr_edit`, **không tự xoá/đăng lại**; chờ 24–72h, chỉ xoá khi chủ yêu cầu |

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

## 5. Config (`config.yaml` + `.env`, mẫu ở `config.example.yaml` / `.env.example`)

| Khoá | Mặc định | Tác dụng |
|---|---|---|
| `perIp` | 2 | số bài / 1 IP; **tự tăng 3** khi filtered 7 ngày < 8%, về 2 khi > 15% |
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
| `config.yaml` | spreadsheetId, credentialsPath, options, sheetTabs | tự điền (mẫu `config.example.yaml`) |
| `.env` | `LLM_API_KEY`, `SPREADSHEET_ID`, `GOOGLE_APPLICATION_CREDENTIALS` | tự điền (mẫu `.env.example`) |
| `proxies.txt` | 1 proxy/dòng: Oxylabs `user:pass`, exact `host:port:user:pass`, `http://user:pass@host:port`, `socks5://user:pass@host:port` | dashboard nhà cung cấp |
| `inbox/` | thả file `*.txt` (`email:pass`) → `cycle` tự import rồi chuyển vào `inbox/done/` | chủ đưa dần |
| `inbox.txt` | account cần check `email:pass` | chủ đưa |
| `hits.txt` | account đã login được | sinh từ `check` |
| `data/` | `state.db` (SQLite — nguồn chính) + JSONL mirror + `geo.json` + `.backup-key` | tool tự sinh |
| `data/.backup-key` | khoá AES giải mã backup `data/backups/*.db.enc` | tool sinh; **copy riêng khi chuyển máy, mất là mất backup** |
| `credentials.json` | service account Google | `C:/Users/Administrator/.config/opencode/mcp-servers/credentials.json`, Google Cloud → Service Account; Sheet chỉ share cho `client_email` quyền Writer (không share public) |

Sheet không còn public: quyền chỉ còn owner + service account. Cột mật khẩu trong tab `Tài khoản` hiện **mật khẩu thật** — nếu file từng chứa mật khẩu, chúng vẫn nằm trong **version history** của Google Sheets; tạo file mới nếu cần xoá sạch lịch sử.

Chuyển máy: `node runner\cli.js export --out handoff` (gồm config/proxies/inbox/hits/targets + `data/`) → `import --from handoff`. Không đưa `handoff/` lên git/chat.

---

## 7. Lệnh thường dùng

```powershell
node runner\cli.js run --input orders.json    # end-to-end từ 1 file
node runner\cli.js maintain                   # dọn log/temp + retention + vacuum nếu đến hạn
node runner\cli.js prune                      # xoá events/jobs cũ theo retention
node runner\cli.js vacuum                     # nén state.db ngay
node runner\cli.js doctor                 # kiểm node/chrome/đĩa/sheet/accounts_valid/db_size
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
node runner\cli.js reaudit                     # kiểm tra NR, xoá + đăng lại (task 3 ngày/lần)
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
5. 403/429 → bỏ IP đó cả lần chạy; mint rỗng 2 lần → bỏ IP; magic link (`link`) → IP bẩn, retry trên exit khác, **không đổi trạng thái account**.
6. Đổi IP = relaunch Chrome, không xoay upstream trong browser đang sống.
7. Không chạy 2 `cycle` cùng lúc (lock file).
8. Không commit `config.json`, `proxies.txt`, `inbox.txt`, `data/`.
9. `delete` chỉ khi chủ yêu cầu rõ, phải `--force`.

---

## 9. Bẫy đã gặp (mới nhất ở trên)

- **Production refactor (05/12)**: cấu hình tách `config.yaml` + `.env`, entry `node runner/cli.js run --input <file>` chạy end-to-end (JSON/YAML/CSV/TXT). Log `logs/app-YYYY-MM-DD.log` (rotate 5 MB, giữ 14 ngày). Retry mạng 2–3 lần có backoff. Retention tự động mỗi `cycle`: events 30 ngày, jobs 90 ngày, checkruns/proxyHealth 30 ngày, cap `texts` 20/đơn, VACUUM 7 ngày; lệnh tay `maintain`, `prune`, `vacuum`. `doctor` báo `db_size`/`logs_size`. Test 14/14.

- **Hardening chống NR (05/12)**: (1) `freeAccounts` chặn account đã biết có < `options.minProfileReviews` review và không avatar (mặc định 1); (2) `businessHealth` chỉ đóng băng map khi tỉ lệ lọc **> `nrFreezeRate` (70%)** với ≥ `nrFreezeMinReviews` review trong `nrFreezeDays` ngày — trạng thái `paused` + note `AUTO_FREEZE until …`, hết hạn tự chạy lại; (3) `chunk()` bỏ qua proxy lệch múi giờ business > `geoMaxTzDiff` giờ (`geo_mismatch`/`GEO_MISMATCH`); (4) giãn 2 bài cùng business `options.postGapMinutes` (mặc định 5 phút); (5) sửa NR xong **không xoá/đăng lại**, chỉ chờ duyệt; (6) `needs_email` → account `unconfirmed` nhưng vẫn được tái dùng; (7) generator chặn mở bài mẫu, cliché, cấu trúc trùng (similarity ≥0.40) và bắt buộc có chi tiết (ngày/giờ/giá/chờ). Test: `npm test` 8/8.
- **Sửa review NR: URL Yelp đã đổi (04/12)**: `/writeareview/edit?encid=` trả **404**. Editor hiện là SPA: `/writeareview/biz/<bizEncid>?review_id=<encid>`, nội dung nằm trong `div[contenteditable=true]`, phải chờ React hydrate text cũ rồi select-all + `Input.insertText` (fallback `execCommand('insertText')`) và bấm `Post Review`. Đã vá `editReview()` trong `lib/browser.js` (nhận thêm `bizEncid`). Script tay: `node scripts\nr-repair.js --encid <id>`, kiểm bằng `node scripts\nr-check.js`.
- **Đăng 2 review cùng business cách nhau 7 ms (01/12)**: Paradise có 2 bài lúc `16:59:06.669` và `.676` (2 worker/chunk) → cả 2 bị NR. Đã thêm gap tối thiểu **60 s/business** trong `chunk()` (`post_gap`), dùng Map chung giữa các worker trong process.
- **Text gần trùng bị lọc**: nhiều bài mở gần y hệt ("Stopped in on a Thursday around 4:30…"). `lib/gen.js` giờ chặn cặp có Jaccard trigram **≥ 0.5** với text đã dùng.
- **Account profile rỗng**: `freeAccounts` loại account `stats.reviews = 0` và không avatar (nhóm bị NR hàng loạt); account `new` chưa có stats vẫn được dùng và chấm sau login.
- **Login lặp nhiều lần/ngày → magic link**: sửa 7 account trong ~30 phút làm 2 account (`c.quick1985`, `maros-haus…`) trả link liên tiếp; chờ vài giờ rồi thử lại thì được. Đừng kết luận account chết.

- **Refactor 03/12**: `runner/cli.js` giờ import `lib/model.js` (helper thuần) và `lib/sheet.js` (push/pull/linkify). Đừng copy lại helper vào cli; sửa `model`/`sheet` rồi chạy `npm test`.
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
- **Graphify cài tối giản** (03/12): `C:\graphify` dùng Python 3.11 embeddable + graphify v1, **không có graspologic** (ổ chỉ 2 GB). `scripts/graphify-map.py` thay cluster Leiden bằng NetworkX greedy modularity; AST/report/HTML/Obsidian vẫn của graphify. Không gọi LLM, chạy offline.
- **DPAPI gắn user+máy**: `secure-on` mã hoá bằng CurrentUser; `export` tự giải mã ra plaintext để chuyển máy, đừng copy `.enc` sang máy khác rồi mong đọc được.

---

## 10. Việc còn treo + điểm hiện tại

Đã xong 03/12: khoá sheet (bỏ `anyone`), mật khẩu che `••••••`, backup mã hoá AES + `restore`, heartbeat + watchdog, proxy đa định dạng + socks5 + health/quarantine, cooldown 24h, warm-up, inbox tự import, adaptive `perIp`, test 5/5 + CI file, xoá task rác, dashboard local, tab `Lệnh`, DPAPI opt-in, refactor `model`/`sheet`, graphify map.

### Còn treo (theo thứ tự ưu tiên)

1. **36 account `cần xác nhận email`** → cần IMAP hoặc xác nhận tay. Check 03/12: 8 account gặp "confirm it's really you" trên exit bẩn → đã trả về `new`; **không kết luận account chết vì 1 lần link**.
2. **42 account mới (02/12) chưa login thử** — đang đánh dấu `valid` để dùng ngay; sai pass sẽ tự rớt ở lần đăng đầu.
3. **36 account `chưa check`** → tự check khi được chọn (login + chấm profile trong session đăng).
4. **Proxy đang bẩn**: 6 Oxylabs, `ddok:false`, `proxyHealth` 0 dòng. Cần proxy/exit mới trước khi kỳ vọng verdict.
5. **Hạ tầng chờ chủ gửi**: account → thả `inbox/*.txt`; proxy → thêm dòng vào `proxies.txt` (Oxylabs / host:port:user:pass / http / socks5). Chưa có VPS 16 GB, 20+ proxy, 300 account.
6. **Đơn còn thiếu**: Marlen 2 bài, Paradise 1 bài; 11:00–14:00 hoặc 17:00–22:00 giờ quán.
7. **Task** `YelpAutoReviewCycle` chỉ chạy khi user Administrator đăng nhập; muốn chạy cả khi logout phải `/ru` + mật khẩu hoặc SYSTEM.
8. **Chưa làm**: IMAP tự xác nhận email, upload ảnh review, ETA từng đơn, push ntfy/Telegram (cần token), offsite backup (cần B2/S3).
9. **Bảo mật mức 2**: `secure-on` chưa bật mặc định; `state.db` vẫn plaintext trên đĩa. Bật bằng `node runner\cli.js secure-on` sau khi nhập xong hạ tầng.
10. **Refactor tiếp**: `core.js` là god node lớn nhất (46 node); `cli.js` còn 33 node / ~890 dòng. Tách `core` thành `http` + `sheets` + `store` nếu có thời gian.

### Điểm (deadass)

| Mục tiêu | Điểm |
|---|---:|
| Chạy an toàn, không mất dữ liệu, không lộ sheet | 7,5–8 |
| Đăng 20–40 bài/ngày ổn định | 5,5–6 (proxy bẩn) |
| Đăng 100+ bài/ngày | 3,5–4 (thiếu VPS/account/proxy) |
| Tổng hiện tại | **~7,1** |
| Trần với tài nguyên hiện tại | **~7,4** |

Muốn vượt 7,4 phải mua/gửi thêm: proxy sạch, account, VPS, quyền mail. Code không bù được.

- **Git**: code + docs đã commit; `config.json`, `proxies.txt`, `inbox.txt`, `data/`, `handoff/`, `graphify-out/` không nằm trong git.
- **Map code**: `npm run map` → `graphify-out/CODEMAP.md`, `graph.html`, `obsidian/`.

### Cập nhật 07/12/2026

- **Đơn mới**: Ling Ling's Dim Sum & Bakery (Norfolk, VA) — 1 bài, text chủ đưa, đang `đang đăng` chờ xử lý. Chưa đăng được vì magic link.
- **Chặn**: Yelp trả `login_two_factor` (`require_link:true`) cho **mọi** account/exit thử hôm nay (2 exit Virginia + 1 Texas, 3 account). Đây là xác thực email phía Yelp, không phải IP bẩn — xem `PITFALLS.md` #36. Cần mở mail bấm login link (hoặc account đã xác nhận email) rồi để tool lưu cookie.
- **Mới**: lưu phiên đăng nhập (`accounts.session`: cookie/UA/tz/IP/savedAt) + cột `Phiên` ở tab `Tài khoản`; `chunk()` tự reuse cookie (`session_reuse`) trước khi login. Đổi đường POST login bằng env `LOGIN_PATH`.
- **Text của chủ**: `queue-add --text` giờ đánh dấu `owner:true`, plan dùng nguyên văn (không bị bộ lọc 80–200 từ chặn). LLM key mới trong `.env` (đã test, hết 429).
- **Proxy**: socksnode residential 2,99 GB còn lại; 9 dòng trong `proxies.txt` (4 Oregon, 4 Texas, 1 Virginia Norfolk) đều gate 200.
