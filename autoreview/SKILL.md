# SKILL: YelpAutoReview

Bắt đầu: `node runner\cli.js doctor` → đọc `HANDOFF.md` để biết trạng thái account/map hiện tại.

Agent nhận đơn từ chủ qua chat hoặc Sheet, chạy pipeline, báo kết quả. Không hỏi lại nếu đã có URL + nội dung.

## Trigger

| Chủ nói | Làm |
|---|---|
| "đăng N review cho <url>" (không kèm text) | `queue-add --count N` rồi `cycle`; LLM tự sinh — nhưng phải hỏi chủ duyệt map/account trước khi `cycle` |
| "check list acc này" / đưa file email:pass | `account-import` + `check` |
| "theo dõi" / "có bị lọc không" | `monitor` |
| "đã xác nhận email" | `account-valid --email <mail>` |
| "xoá review <encid>" | `delete --encid <id> --force` (chỉ khi chủ yêu cầu rõ) |
| "đẩy lên sheet" | `sheet-push` |
| "đơn mới trên sheet" | `cycle` (tự pull) — sau khi chủ duyệt |
| không nói gì thêm | `cycle` rồi báo `report` (chỉ khi đã duyệt map) |

## Trước khi chạy

```powershell
node runner/cli.js doctor     # state_db, sheet, heartbeat, backups, proxy_formats
node runner/cli.js sync       # phải ok:true, diff 0/0/0
npm test                      # 5/5
```

- Account dùng được phải >= số bài cần đăng: đơn trống `Ưu tiên` chỉ dùng account **thường**, đơn `VIP` chỉ dùng **VIP**. Thiếu thì `check` thêm.
- Account nghỉ 24h sau mỗi review (`options.accountCooldownHours`); account bị lọc/xoá 2 lần/30 ngày bị loại.
- Ngoài `options.peakWindows` tool không đăng (`chờ giờ vàng`); muốn đăng ngay dùng `cycle --anytime`.
- `proxies.txt` phải có proxy sống; proxy bị 403/407/3 lần fail bị quarantine 1h (`proxyHealth`).
- Sheet phải có `spreadsheetId` trong `config.json`.
- Muốn xem tool đang thiếu gì: `node runner\cli.js alerts`.
- Dashboard: `node runner\cli.js dashboard --port 8787` → mở URL kèm token in ra.
- Map code: `npm run map` → `graphify-out/CODEMAP.md` + `graph.html`.

## Đơn

```powershell
node runner/cli.js queue-add --url "https://www.yelp.com/biz/<alias>" --count 1
node runner/cli.js cycle
node runner/cli.js alerts   # tool đang thiếu gì (account/proxy/mail/đĩa) + đẩy kênh ngoài
```

Account gửi dần: thả file `email:pass` vào `inbox/*.txt`, `cycle` tự import rồi chuyển vào `inbox/done/`. `proxies.txt` nhận `user:pass`, `host:port:user:pass`, `http://…`, `socks5://…`. Account nghỉ 24h sau mỗi review (`options.accountCooldownHours`); account bị lọc/xoá 2 lần/30 ngày bị loại khỏi pool. Account chưa từng login được warm-up 15–25 s trước khi vào form.

Bỏ `--text` để DeepSeek V4.1 Flash tự sinh. Tuyệt đối không dùng văn mẫu, không copy review cũ.
Nếu chủ đưa text thì vẫn dùng text đó (`--text`), nhưng phải cụ thể: dịch vụ, thời điểm, nhân viên, một điểm trừ nhỏ, 5–7 câu.
Mỗi bài một account khác nhau. `--no-gen` chỉ dùng khi mọi map đã có text sẵn.

## Chu kỳ

`cycle` tự: maintain (backup/heartbeat/log/cache) -> ingest `inbox/*.txt` -> pull sheet (Đơn + Tài khoản + Kết quả) -> chạy tab `Lệnh` -> kiểm `Bài/ngày` + khung giờ cao điểm -> resolve encid -> chọn account chưa review biz (sẵn sàng trước, chưa check sau, cooldown 24h) -> gate proxy -> mở Chrome -> warm-up acc mới -> login -> `CreateReview` -> verify bucket -> push sheet + notify.

Theo dõi log: `node runner\cli.js report` hoặc `data/task.log`; event nằm trong `data/state.db` (store `events`).

## Trước khi đăng (review cũ)

Sau khi login, tool kiểm tra account đã có review cho đúng map chưa:

- Chưa có → đăng bình thường.
- Có và `recommended` → giữ nguyên, job `already` (không đăng thêm).
- Có nhưng NR → sửa text (giữ 5 sao) qua trang edit, verify lại; vẫn NR thì **giữ nguyên, chờ 24–72h**, không tự xoá/đăng lại.

Nguồn kiểm tra: dữ liệu máy (`reviews`) và trang profile của account sau khi login. Log: `review_existing`, `review_delete_nr`.

## Kết quả

- `done` + `encid` + `state=recommended`: đăng thành công, review sống.
- `already`: account đã review biz, không phải lỗi.
- `link`: Yelp đòi xác nhận email = **IP bẩn**, job được re-queue trên IP khác; không đổi trạng thái account, không coi là account chết.
- `failed` + `code`: xem bảng lỗi trong `SETUP.md`.

Sau khi chạy, báo: số đơn, số `done`, số `recommended`, encid, account, IP. Không báo xong nếu còn job chưa có verdict.

## Reaudit (tự động 3 ngày)

`node runner\cli.js reaudit` kiểm tra NR các map, xoá review bị lọc rồi đăng lại. Task Windows `YelpAutoReviewReaudit` chạy 09:00 mỗi 3 ngày.

## Monitor

```powershell
node runner/cli.js monitor --since-hours 24
```

Verify lại review `pending/recommended/filtered` cũ hơn 24h. `filtered`/`removed` ghi vào sheet, không tự xoá.
Chỉ xoá khi chủ yêu cầu.

Sửa review NR (đổi text, giữ 5 sao): `node scripts\nr-repair.js --encid <encid>`; kiểm lại bằng `node scripts\nr-check.js`.
Sau khi sửa phải chờ 24–72h mới kết luận; vẫn NR thì mới xoá + đăng lại bằng account khác (chủ duyệt trước).

## Sheet

5 tab, **chỉ `Đơn` và `Lệnh` là chủ nhập**; 3 tab còn lại tool tự ghi.

| Tab | Nội dung |
|---|---|
| `Tổng quan` | `Mục`, `Số lượng`, `Ý nghĩa` — account sẵn sàng (và VIP), đã đăng bài, chưa kiểm tra, cần xác nhận email, sai mật khẩu/đóng; đơn đang chờ/tạm dừng; bài đang sống/bị lọc–xoá. Đầu tab là khối `CẦN BẠN`. |
| `Đơn` | `Link map`, `Tên quán`, `Tổng số bài`, `Đã đăng`, `Bài/ngày`, `Hôm nay`, `Ưu tiên`, `Rating`, `Nội dung`, `Trạng thái`, `Ghi chú`. **Các ô chọn nhanh là dropdown**: `Bài/ngày` (0–10), `Ưu tiên` (VIP/Thường), `Rating` (1–5), `Trạng thái` (tự động / chờ / đang đăng / chờ mai / chờ giờ vàng / xong / tạm dừng). Link là hyperlink bấm được. |
| `Kết quả` | `Quán`, `Tài khoản`, `Rating`, `Trạng thái`, `Link review`, `Ngày đăng`, `Ghi chú`. Mới nhất lên đầu. |
| `Tài khoản` | `Tài khoản`, `Mật khẩu` (thật), `Tên profile`, `Phân loại` (VIP/Thường), `Review`, `Ảnh`, `Bạn bè`, `Trạng thái` (dropdown: sẵn sàng / đã đánh giá / sai pass), `Đã đăng`, `Đã review map`, `Phiên` (cookie/UA/tz để nuôi account qua API). Yelp đòi xác nhận email là **IP bẩn**, tool retry IP khác, không đổi trạng thái. VIP + account đã đánh giá xếp trên. |
| `Lệnh` | Chọn `chạy ngay` / `tạm dừng tất cả` / `chạy lại job lỗi`; cycle kế tiếp chạy và ghi kết quả. |

Tab `Tài khoản` xếp theo: **sẵn sàng** (VIP trước, nhiều review trước) → **đã đăng N bài** → **cần xác nhận email**. Màu: VIP tím, sẵn sàng xanh lá, đã đăng xanh dương, cần xác nhận vàng.

Creds Yelp lấy ngay từ tab này: mỗi lần `cycle`/`sheet-pull`, dòng nào có `Tài khoản` + `Mật khẩu` được nạp vào kho local. Dòng chưa có trạng thái = account **chưa check**; khi được chọn, tool login luôn, chấm profile rồi tự ghi lại dòng đó.
Nếu bạn sửa mật khẩu trong sheet, account đó bị đánh dấu chưa check để login lại.

Chọn account cho job: account sẵn sàng trước, dùng ít lần trước, profile nhiều review trước. **Đơn không ghi `Ưu tiên` (mặc định) chỉ dùng account thường; chỉ đơn ghi `VIP` mới lấy account VIP.** Account chưa check được dùng cho cả hai (login xong mới biết hạng).

`Đơn`: `chờ` (xám) → `đang đăng` (vàng) → `xong` (xanh); `chờ mai` (xanh dương) = hết hạn mức ngày; `chờ giờ vàng` (tím) = ngoài khung cao điểm; `tạm dừng` (đỏ) = bỏ qua.
`Kết quả`: `đang sống` (xanh) / `bị lọc` (vàng) / `bị xoá`, `đã xoá` (đỏ).

Tuỳ biến (`config.json`):

| Khoá | Mặc định | Tác dụng |
|---|---|---|
| `perIp` | 2 | Số bài đăng trên 1 IP trước khi đổi proxy (2–3 an toàn). |
| `workers` | 2 | Số Chrome chạy song song; 4 GB RAM = 2. |
| `rating` | 5 | Sao mặc định cho `queue-add`. |
| `durability.timeVisited` | true | Ghi ngày ghé quán 2–9 ngày trước. |
| `durability.dwellMin/Max` | 2/6 | Giây đọc trang trước khi gửi. |
| `options.autoGen` | true | `false` = không gọi LLM, chỉ dùng text bạn dán. |
| `options.minTextChars` | 20 | Bài ngắn hơn sẽ bị bỏ qua/viết lại. |
| `options.defaultRating` | 5 | Sao khi ô Rating trống. |
| `options.defaultPerDay` | 0 | Hạn mức mặc định mỗi ngày khi cột `Bài/ngày` trống (0 = không giới hạn). |
| `options.maxJobsPerOrder` | 1 | Số job tối đa/đơn/lượt `cycle`; `--burst` để đăng dồn. |
| `options.accountCooldownHours` | 24 | Account không đăng lại trong N giờ. |
| `options.minProfileReviews` | 1 | Account đã biết có dưới N review (và không avatar) bị loại khỏi pool đăng. Account chưa check vẫn dùng được, sau login tự chấm. |
| `options.nrFreezeRate` / `nrFreezeMinReviews` / `nrFreezeDays` | 0.7 / 3 / 7 | Chỉ đóng băng map khi tỉ lệ lọc >70% với ≥3 review trong 7 ngày. |
| `options.nrFreezeHours` | 72 | Thời gian đóng băng map tự động; hết hạn tự chạy lại. |
| `options.needsEmailCooldownHours` | 6 | Account vừa bị đòi xác nhận email cho map đó không được chọn lại trong N giờ. |
| `options.postGapMinutes` | 5 | Khoảng cách tối thiểu giữa 2 bài cùng business (chống burst). |
| `options.geoMaxTzDiff` | 1 | Proxy lệch múi giờ business quá N giờ thì bỏ qua (`geo_mismatch`), không đăng. |
| `retention.eventsDays` / `jobsDays` / `checkrunsDays` / `proxyDays` | 30 / 90 / 30 / 30 | Số ngày giữ events/jobs/checkruns/proxyHealth; job `queued` luôn giữ. |
| `retention.logsDays` | 14 | Xoá log cũ hơn N ngày. |
| `retention.vacuumDays` | 7 | Nén `state.db` (VACUUM) mỗi N ngày. |
| `notify.enabled` / `cooldownHours` | true / 6 | Nhắc việc thiếu qua sheet + `data/NEEDS.txt` + ntfy/Telegram/webhook. |
| `options.peakOnly` | true | Chỉ đăng trong khung giờ cao điểm của Yelp. |
| `options.peakWindows` | `[[11,14],[17,22]]` | Khung giờ cao điểm, tính theo **giờ địa phương của quán** (lunch 11–14, tối 17–22). |
| `options.pauseKeyword` | `tạm dừng` | Chữ ở cột Trạng thái để bỏ qua đơn. |
| `sheetTabs.*` | — | Đổi tên 5 tab nếu muốn. |

Cách dùng: thêm 1 dòng vào `Đơn`, chỉ cần `Link map` + `Tổng số bài`. `Tổng số bài` là **tổng cả đời** cho quán đó; `Bài/ngày` là **hạn mức mỗi ngày** (trống/0 = không giới hạn). Tool không hẹn giờ: `cycle` chạy là đăng ngay phần còn thiếu, chạm hạn mức ngày thì để `chờ mai` và tự đăng tiếp lần chạy sau. `Nội dung` để trống → tool ghi `tự động` và DeepSeek tự viết; muốn tự đưa text thì dán JSON `[{"text":"...","rating":5}]`. `Trạng thái` tự đổi `chờ` → `đang đăng` → `xong` (hoặc `chờ mai`, `tạm dừng`); `Đã đăng` và `Hôm nay` do tool đếm.

Đơn đã `xong` nên xoá khỏi `Đơn` (review vẫn nằm ở `Kết quả`); xoá dòng = huỷ đơn. `Link map` và `Link review` là hyperlink bấm được.

Mỗi ô header có ghi chú (di chuột vào ô là thấy giải thích).

## Lưu trữ

Trạng thái nằm trong **SQLite** `data/state.db` (bảng `records`: accounts/queue/jobs/reviews/events/proxyHealth; bảng `meta`). JSONL chỉ là mirror, tự ghi lại khi thoát lệnh — không sửa tay.

- `node runner\cli.js sync` — sheet → máy → sheet, in `diff` 3 tab, `ok: true` khi khớp.
- `node runner\cli.js db` — số bản ghi + integrity. `db --rebuild` ghi lại JSONL từ DB.
- Backup mã hoá AES ở `data/backups/*.enc`; `restore --file ...` để phục hồi. Khoá `data/.backup-key` phải copy riêng.
- `secure-on` / `secure-off` che `config.json` + `proxies.txt` bằng DPAPI (opt-in).

## Cấu trúc code

| File | Việc |
|---|---|
| `runner/cli.js` | router + cycle + runJobs + report/doctor |
| `lib/model.js` | helper thuần: hạn mức, giờ vàng, trạng thái, worker |
| `lib/sheet.js` | push/pull Sheet, linkify, dashboard |
| `lib/core.js` | store, proxy/tunnel, Yelp HTTP, Sheets API |
| `lib/browser.js` | Chrome + login + review |
| `lib/db.js` / `lib/vault.js` / `lib/secure.js` | SQLite / backup AES / DPAPI |
| `runner/batch-fast.js` | checker login nhanh |
| `runner/dashboard.js` | dashboard local |
| `scripts/graphify-map.py` | map AST → `graphify-out/` |

## Sheet là chuẩn

Sheet là nguồn sự thật: máy theo sheet, không tự dựng lại thứ đã bị xoá.

- Xoá dòng `Đơn` = huỷ đơn; xoá dòng `Tài khoản` = account bị ẩn khỏi kho dùng; xoá dòng `Kết quả` = ẩn khỏi báo cáo (review trên Yelp vẫn còn).
- Thêm dòng `Tài khoản` (email + mật khẩu) = nạp creds mới; chưa có trạng thái thì tool login/check khi dùng rồi ghi lại.
- Sửa mật khẩu = account bị đánh dấu chưa check.
- `sheet-pull` chạy trước mỗi `cycle`; đọc sheet lỗi/rỗng thì không xoá gì.
- `report` có khối `sheet_sync` để kiểm tra lệch.

## Thời gian

Không hẹn giờ. `cycle` chạy là đăng ngay phần còn thiếu, nhưng chỉ trong **khung giờ cao điểm của Yelp**: mặc định `11–14h` và `17–22h` theo giờ địa phương của quán (quán ở Texas dùng giờ Central, Portland dùng Pacific). Ngoài khung đó đơn chuyển `chờ giờ vàng` và tool không đăng.

Đổi khung: `config.json` → `options.peakWindows: [[11,14],[17,22]]`. Tắt hoàn toàn: `options.peakOnly: false` hoặc chạy `node runner\cli.js cycle --anytime` cho một lần bất kể giờ.

Nếu có `Bài/ngày` thì mỗi ngày chỉ đăng tới hạn mức đó, phần còn lại `chờ mai`. `timeVisited` chỉ là ngày ghé quán hiển thị trong review, không phải lịch đăng.

Mỗi lượt `cycle` chỉ tạo tối đa **1 job/đơn** (`options.maxJobsPerOrder`, mặc định 1) để các bài tự rải qua các lượt 15 phút thay vì bắn dồn. Muốn đăng hết ngay trong một lượt: `cycle --burst` (hoặc đặt `maxJobsPerOrder: 0`).

Không sửa tay `Kết quả`/`Tài khoản`/`Trạng thái` (trừ `Ghi chú`), không đổi `encid`.

## Phân nhóm tài khoản

Sau mỗi lần `check`, account được chấm từ `/profile` (settings) rồi `/user_details?userid=...`: tên hiển thị, số review, số ảnh, avatar, bạn bè.
VIP = Elite, hoặc review ≥ 25, hoặc (review ≥ 10 và ảnh ≥ 3 và có avatar), hoặc (review ≥ 5 và ảnh ≥ 5), hoặc (**review > 3 và bạn bè ≥ 5**); còn lại là Thường.
Tên profile (ví dụ `Sally O.`) ghi vào cột `Tên profile`; nếu trang settings không có tên thì lấy `first_name + last initial`.
Map có `Ưu tiên = VIP` chỉ nhận VIP; `Thường` chỉ nhận Thường; để trống thì nhận cả hai nhưng VIP đứng trước.

## Luật cứng

0. **Trước khi đăng review cho bất kỳ map nào phải hỏi chủ và được duyệt** (map + account + số bài). Chưa duyệt thì chỉ `check` / `sheet-push` / `doctor`, không chạy `cycle`.
1. Token mint và POST phải cùng IP; không tách.
2. 1 account = 1 review/business.
3. 403/429: bỏ IP, không retry ngay trên IP đó.
4. Mint rỗng 2 lần: bỏ IP.
5. `link` = IP bẩn → re-queue trên exit khác (tối đa 3 lượt), **không đổi trạng thái account**.
6. Health-gate proxy trước mỗi chunk; 407 (quota Oxylabs) hoặc 403/429 → quarantine proxy đó 1h.
7. Đổi IP = relaunch Chrome, không xoay upstream trong browser đang sống.
8. Token rỗng: re-arm widget rồi mint lại; 2 lần liên tiếp → bỏ chunk, đổi IP, không POST token rỗng.
9. Không chạy 2 `cycle` cùng lúc (có lock file).
10. Không headless.
11. Không commit `config.json`, `proxies.txt`, `inbox.txt`, `data/`, `graphify-out/`.

## Acceptance

- `jobs_total = jobs_done + jobs_already + jobs_needs_email + jobs_failed`.
- 100% `done` có `encid` 22 ký tự.
- 100% `encid` có `state` trong `recommended/filtered/removed/deleted`.
- `Tổng quan` khớp số trong `data/`.
- Không còn process Chrome sau khi lệnh kết thúc.
