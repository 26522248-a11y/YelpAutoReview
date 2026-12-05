# YelpAutoReview

> Agent mới: đọc **HANDOFF.md** trước, sau đó **SKILL.md**.

Pipeline khép kín cho Yelp:

```
stuffing account  ->  đơn của chủ  ->  đăng review  ->  verify  ->  monitor  ->  Google Sheet
```

- `runner/batch-fast.js`: checker account (250 dòng/IP, encoded endpoint), gọi trực tiếp từ CLI, không PowerShell.
- `runner/cli.js`: điều phối toàn bộ; account chỉ được dùng khi đã `valid`.
- `lib/`: HTTP qua proxy, CDP/Chrome, GraphQL Yelp, Google Sheets, SQLite (`data/state.db`) + mirror JSONL.
- Google Sheet là bảng điều khiển: chủ thêm đơn vào `Đơn`, xem `Kết quả` / `Tổng quan`.

Nội dung review do model cấu hình trong `config.json` (`llm.model`, mặc định **claude-haiku-5-5**) sinh qua OpenCode Go (`opencode.ai/inference/go`), mỗi bài một văn phong khác, không dùng mẫu.

## Độ bền review

Mỗi lần đăng inject thêm:

- `timeVisited`: ngày ghé thăm lùi 2–9 ngày, rơi vào 10–19 h giờ địa phương của quán (Int epoch giây).
- Dwell theo độ dài text (~200 từ/phút, 1,6–6,5 s) + scroll + di chuyển chuột trước khi gửi.
- **Địa điểm**: suy ra thành phố/state từ 50 review public, geocode ra lat/lng, cache lại. Khi đăng: proxy lọc đúng city (`-city-san_francisco`), timezone theo state, geolocation override đúng toạ độ quán.
- Viewport ngẫu nhiên trong 4 kích thước phổ biến; `tzNow` được ghi log để kiểm tra.
- Text do LLM sinh, chống trùng theo từng map; map `Ưu tiên = VIP` dùng account nhiều lịch sử.
- `reviewOrigin = biz-details-war-button` (đúng luồng từ trang business).

## Chạy nhanh (một lệnh)

```powershell
copy config.example.yaml config.yaml   # sửa spreadsheetId/options nếu cần
copy .env.example .env                 # điền LLM_API_KEY, SPREADSHEET_ID, GOOGLE_APPLICATION_CREDENTIALS
node runner/cli.js run --input examples/orders.sample.json
```

`run` tự làm toàn bộ: nạp account/proxy trong file input → tạo đơn → viết content → đăng → verify → đẩy Sheet → in JSON tổng kết.
Chỉ cần thay file input, không sửa code:

| Định dạng | Nội dung |
|---|---|
| `.json` / `.yaml` | `{ "orders": [...], "accounts": ["email:pass"], "proxies": ["..."], "options": {...} }` |
| `.csv` | cột `url,count,perDay,priority,rating,text` (header bắt buộc) hoặc `email,password` |
| `.txt` | mỗi dòng `https://yelp.com/biz/alias[,count]` hoặc danh sách `email:pass` |

Cờ hữu ích: `--dry` (chỉ lập kế hoạch), `--anytime` (bỏ khung giờ vàng), `--burst` (đăng dồn), `--log-level debug`, `--log-file logs/run.log`.
Log ghi ở `logs/app-YYYY-MM-DD.log` (tự rotate 5 MB). Retry mạng tự động 3 lần với backoff.

## Cài

```powershell
git clone https://github.com/26522248-a11y/YelpAutoReview C:\YelpAutoReview
cd C:\YelpAutoReview
copy config.example.yaml config.yaml
copy .env.example .env
node runner/cli.js doctor
```

`proxies.txt` (Oxylabs `user:pass`, `host:port:user:pass`, `http://…`, `socks5://…`) và `inbox.txt`/`inbox/*.txt` (`email:pass` mỗi dòng) là file bí mật, không có trong git.

## Lệnh

| Lệnh | Việc |
|---|---|
| `run --input <file>` | **end-to-end**: nạp account/proxy/đơn từ file → sinh content → đăng → verify → Sheet → JSON tổng kết |
| `reaudit` | kiểm tra NR 2 map, xoá review bị lọc và đăng lại (task `YelpAutoReviewReaudit` chạy mỗi 3 ngày) |
| `maintain` | dọn log/temp, retention events/jobs, nén DB (tự chạy đầu mỗi `cycle`) |
| `prune` / `vacuum` | xoá dữ liệu cũ theo `retention` / nén `state.db` ngay |
| `doctor` | kiểm tra node/Chrome/đĩa/config/sheet |
| `sheet-init` | tạo tab + header + share |
| `account-import --file inbox.txt` | nạp account mới |
| `account-valid --email <mail>` | đánh dấu valid sau khi xác nhận email |
| `account-pass --email <mail>` | lấy mật khẩu (tab `Tài khoản` cũng hiện mật khẩu thật) |
| `check --take 250 --workers 2` | chạy checker, ghi `valid/dead/unconfirmed`; bỏ qua acc đang `valid` (thêm `--recheck` để check lại) |
| `queue-add --url <biz> [--text "..."] [--count N]` | thêm đơn; bỏ `--text` để LLM tự sinh |
| `cycle` | pull đơn pending -> plan -> đăng -> verify -> push sheet |
| `monitor` | verify lại review cũ, cập nhật filtered/removed |
| `alerts [--test]` | xem tool đang thiếu gì và nhắc chủ (sheet + `data/NEEDS.txt` + ntfy/Telegram/webhook nếu cấu hình) |
| `delete --encid <id> --force` | login đúng account và xoá review (không hoàn tác) |
| `sync` | pull + push + đối chiếu số dòng 3 tab (diff, ok) |
| `db [--rebuild]` | xem SQLite `data/state.db` / ghi lại JSONL mirror |
| `restore --file <backup.enc>` | phục hồi `state.db` từ backup mã hoá (dừng cycle trước) |
| `secure-on` / `secure-off` | che/giải mã `config.json`, `proxies.txt` bằng DPAPI |
| `dashboard [--port 8787]` | dashboard local (token in ra khi start) |
| `report` | thống kê local |

`cycle` là lệnh chính. Chạy định kỳ (Task Scheduler) hoặc sau mỗi lần chủ thêm đơn.

## Code map

Graphify cài all-users tại `C:\graphify` (Python 3.11 + graphify v1, đã thêm vào PATH máy). Chạy:

```powershell
npm run map
```

Kết quả trong `graphify-out/`: `CODEMAP.md`, `GRAPH_REPORT.md`, `graph.html`, `graph.json`, vault `obsidian/`. Script `scripts/graphify-map.py` chỉ map code (AST, không gọi LLM) nên chạy offline.
## Hiệu năng và ổn định

- `--workers` tự tính theo RAM trống (~1,5 GB/worker), không cần chỉnh tay.
- Mỗi worker giữ **một Chrome** cho nhiều IP: đổi proxy qua relay, xoá cookie/storage giữa chunk, cache đĩa giữ lại (trang warm ~0,1 MB thay vì ~1,5 MB). Gate, lấy IP và mint chạy song song; token account kế pre-mint trong lúc create.
- Verify chỉ chạy trên review `created`, một query theo business; sheet ghi bằng **1 request batch** thay vì 10.
- Magic-link được retry tự động 1 lần trên IP khác; mint rỗng và `block` giữ job ở `queued`, không đánh account chết oan.
- Cầu dao: 9 lần chunk fail liên tiếp thì dừng run, phần còn lại giữ nguyên trong queue.

`--mock` giả lập toàn bộ create/verify, không cần proxy/Chrome — dùng để test plan, chia account, sheet:

```powershell
node runner\cli.js cycle --mock
```

Sàn thời gian thật là hCaptcha (2–12 s/lần mint) và Yelp (create 2–3 s). Muốn nhanh gấp nhiều lần phải tăng worker + IP; code chỉ cắt phần lãng phí.

## Luồng `cycle`

1. `sheet-pull`: lấy các đơn còn slot từ `Đơn`.
2. Resolve URL -> `businessEncid` (cache `targets.json`).
3. Chọn account `valid` chưa review business đó; thiếu thì báo `no_account`.
4. Chia chunk `per-ip`, mỗi chunk một session proxy mới, gate 200 trước khi mở Chrome.
5. Login từng account (hCaptcha + `zss`), gửi `CreateReview` bằng một GraphQL mutation.
6. Verify ngay bằng 2 bucket `notRecommendedReviews` / `adminRemovedReviews`.
7. Đẩy toàn bộ trạng thái lên sheet; `Tổng quan` cập nhật đếm.

Trạng thái job: `queued -> done | already | needs_email | failed`.
Trạng thái review: `pending -> recommended | filtered | removed | deleted`.

## Google Sheet

File: `1144j35xg59JXmQYG691iNPnjnxykJDmvQ7FR6LKJbpQ` (chỉ owner + service account; đã bỏ quyền `anyone`). Tab `Tài khoản` hiện **mật khẩu thật** (chỉ owner + service account đọc được).

- `Đơn` (chủ nhập): `Link map`, `Tên quán`, `Tổng số bài`, `Đã đăng`, `Bài/ngày`, `Hôm nay`, `Ưu tiên`, `Rating`, `Nội dung`, `Trạng thái`, `Ghi chú`. `Tổng số bài` là tổng cả đời; `Bài/ngày` là hạn mức mỗi ngày (trống/0 = không giới hạn). Các ô `Bài/ngày`, `Ưu tiên`, `Rating`, `Trạng thái` là **dropdown** để chọn nhanh. Tool điền `Tên quán`, `Đã đăng`, `Hôm nay`, `Trạng thái` (`chờ` → `đang đăng` → `xong` / `chờ mai` / `chờ giờ vàng`); chọn `tạm dừng` để bỏ qua.
- `Kết quả`: quán, account, rating, trạng thái (`đang sống`/`bị lọc`/`bị xoá`/`đã xoá`), link review `hrid`, ngày đăng.
- `Tài khoản`: account, mật khẩu (thật), tên profile, **phân loại (VIP/Thường)**, review, ảnh, bạn bè, trạng thái (`sẵn sàng` / `đã đánh giá` / `sai pass`; Yelp đòi xác nhận email = IP bẩn, tool tự retry IP khác — không phải trạng thái), số bài đã đăng, **các map đã review**. VIP và account đã đánh giá luôn xếp trên.
- `Lệnh`: chọn `chạy ngay` / `tạm dừng tất cả` / `chạy lại job lỗi`; lượt `cycle` kế tiếp chạy và ghi `ok` + thời gian.
- Đơn mặc định (Ưu tiên trống) chỉ dùng account **thường**; chỉ đơn ghi `VIP` mới dùng account VIP.
- `Tổng quan`: bảng `Mục | Số lượng | Ý nghĩa` — account sẵn sàng (và VIP), đã đăng bài, chưa kiểm tra, cần xác nhận email, sai mật khẩu/đóng; đơn đang chờ/tạm dừng; bài đang sống/bị lọc–xoá.
- `Tài khoản` xếp thứ tự: sẵn sàng (VIP trước, nhiều review trước) → đã đăng N bài → cần xác nhận email. Màu: VIP tím, sẵn sàng xanh lá, đã đăng xanh dương, cần xác nhận vàng, lỗi đỏ. Mọi ô header đều có ghi chú giải thích.

Bảng được định dạng sẵn: header xanh đậm chữ trắng, khoá dòng 1, kẻ sọc, bộ lọc, màu theo trạng thái, độ rộng cột cố định. Chạy `node runner\cli.js sheet-init` để dựng lại format; `sheet-push` chỉ ghi dữ liệu.

Chủ chỉ cần thêm dòng vào `Đơn` (tối thiểu `Link map` + `Tổng số bài`). `Tổng số bài` là tổng cho quán đó, không phải số bài/ngày. Tool tự chia account `valid` chưa review map đó, ưu tiên `VIP` trước.
`Nội dung` để trống thì tool ghi `tự động` và `cycle` gọi model llm.model sinh đủ; muốn tự đưa text thì dán `[{"text":"...","rating":5}]`. `--no-gen` để tắt sinh.

## Sheet là chuẩn

Dữ liệu hiển thị trên sheet là chuẩn; máy phải theo sheet, không tự dựng lại thứ bạn đã xoá.

| Bạn làm trên sheet | Tool làm gì |
|---|---|
| Xoá dòng trong `Đơn` | huỷ đơn đó ở máy (lịch sử review vẫn giữ) |
| Thêm dòng `Đơn` (Link map + Tổng số bài) | tạo đơn mới, đăng ở lần chạy sau |
| Xoá dòng trong `Tài khoản` | account bị ẩn khỏi kho dùng, không tự thêm lại |
| Thêm dòng `Tài khoản` (email + mật khẩu) | nạp creds; chưa có trạng thái thì tool login/check khi dùng |
| Sửa mật khẩu trong `Tài khoản` | account đánh dấu chưa check để login lại |
| Xoá dòng trong `Kết quả` | ẩn khỏi báo cáo, không đẩy lại (review trên Yelp vẫn còn) |
| Sửa `Trạng thái` đơn thành `tạm dừng` | tool bỏ qua đơn đó |

`sheet-pull` chạy trước mỗi `cycle`, nên mọi thay đổi trên sheet được áp dụng trước khi lên kế hoạch đăng. Chỉ đọc sheet lỗi/rỗng thì tool không xoá gì (tránh mất dữ liệu oan).

Kiểm tra lệch: `node runner\cli.js report` có khối `sheet_sync` (`accounts_removed`, `reviews_hidden`).

## Thời gian đăng

Tool không hẹn giờ. `cycle` chạy là đăng ngay các bài còn thiếu, theo thứ tự dòng trong `Đơn`, mỗi account 1 bài/quán, 2 bài mỗi IP.

- `Tổng số bài` = tổng cả đời cho quán đó.
- `Bài/ngày` = hạn mức mỗi ngày (trống hoặc 0 = không giới hạn). Chạm hạn mức thì đơn chuyển `chờ mai`, lần chạy sau tự đăng tiếp.
- **Giờ đăng**: chỉ đăng trong khung cao điểm của Yelp — mặc định `11–14h` và `17–22h` theo giờ địa phương của quán (`options.peakWindows`). Ngoài khung đơn ở trạng thái `chờ giờ vàng`. Muốn đăng ngay bất kể giờ: `node runner\cli.js cycle --anytime`; muốn tắt hẳn: `options.peakOnly: false`.
- Muốn mỗi ngày 1 bài cho quán: `Tổng số bài = 30`, `Bài/ngày = 1`, bật Task Scheduler chạy `cycle` mỗi ngày.
- **Rải bài**: mỗi lượt `cycle` chỉ tạo tối đa 1 job/đơn (`options.maxJobsPerOrder`, mặc định 1), các bài còn lại tự rải qua các lượt 15 phút. Muốn đăng dồn một lượt: `cycle --burst`.
- `timeVisited` (2–9 ngày trước) chỉ là ngày ghé quán hiển thị trong review, không phải lịch đăng.

## An toàn

- 1 account = 1 review/business (Yelp trả `CANNOT_CREATE_REVIEW_UPDATE`).
- Token captcha phải mint và dùng cùng IP; mỗi chunk buộc `-sessid-`.
- 403/429 -> bỏ IP ngay. Gate 000/407 -> đổi proxy.
- `link` lần 1 = IP bẩn, re-queue trên exit khác; chỉ `needs_email` khi link lặp lại lần 2. Account `valid` không bị hạ.
- Account nghỉ 24h sau mỗi review; account bị lọc/xoá 2 lần/30 ngày bị loại; acc mới được warm-up trước khi đăng.

Chi tiết vận hành: `SKILL.md`. Cài máy mới: `SETUP.md`.
