# YelpAutoReview

> Agent mới: đọc **HANDOFF.md** trước, sau đó **SKILL.md**.

Pipeline khép kín cho Yelp:

```
stuffing account  ->  đơn của chủ  ->  đăng review  ->  verify  ->  monitor  ->  Google Sheet
```

- `runner/batch-fast.js`: checker account (250 dòng/IP, encoded endpoint), gọi trực tiếp từ CLI, không PowerShell.
- `runner/cli.js`: điều phối toàn bộ; account chỉ được dùng khi đã `valid`.
- `lib/`: HTTP qua proxy, CDP/Chrome, GraphQL Yelp, Google Sheets, store JSONL.
- Google Sheet là bảng điều khiển: chủ thêm map vào `Map`, xem `Review` / `Tổng quan`.

Nội dung review do **DeepSeek V4.1 Flash** sinh qua OpenCode Go (`opencode.ai/inference/go`), mỗi bài một văn phong khác, không dùng mẫu.

## Độ bền review

Mỗi lần đăng inject thêm:

- `timeVisited`: ngày ghé thăm lùi 2–9 ngày, rơi vào 10–19 h giờ địa phương của quán (Int epoch giây).
- Dwell theo độ dài text (~200 từ/phút, 1,6–6,5 s) + scroll + di chuyển chuột trước khi gửi.
- **Địa điểm**: suy ra thành phố/state từ 50 review public, geocode ra lat/lng, cache lại. Khi đăng: proxy lọc đúng city (`-city-san_francisco`), timezone theo state, geolocation override đúng toạ độ quán.
- Viewport ngẫu nhiên trong 4 kích thước phổ biến; `tzNow` được ghi log để kiểm tra.
- Text do LLM sinh, chống trùng theo từng map; map `Ưu tiên = VIP` dùng account nhiều lịch sử.
- `reviewOrigin = biz-details-war-button` (đúng luồng từ trang business).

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
| `account-valid --email <mail>` | đánh dấu valid sau khi xác nhận email |
| `check --take 250 --workers 2` | chạy checker, ghi `valid/dead/unconfirmed`; bỏ qua acc đang `valid` (thêm `--recheck` để check lại) |
| `queue-add --url <biz> [--text "..."] [--count N]` | thêm đơn; bỏ `--text` để LLM tự sinh |
| `cycle` | pull đơn pending -> plan -> đăng -> verify -> push sheet |
| `monitor` | verify lại review cũ, cập nhật filtered/removed |
| `delete --encid <id> --force` | login đúng account và xoá review (không hoàn tác) |
| `report` | thống kê local |

`cycle` là lệnh chính. Chạy định kỳ (Task Scheduler) hoặc sau mỗi lần chủ thêm đơn.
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

1. `sheet-pull`: lấy các map còn slot từ `Map`.
2. Resolve URL -> `businessEncid` (cache `targets.json`).
3. Chọn account `valid` chưa review business đó; thiếu thì báo `no_account`.
4. Chia chunk `per-ip`, mỗi chunk một session proxy mới, gate 200 trước khi mở Chrome.
5. Login từng account (hCaptcha + `zss`), gửi `CreateReview` bằng một GraphQL mutation.
6. Verify ngay bằng 2 bucket `notRecommendedReviews` / `adminRemovedReviews`.
7. Đẩy toàn bộ trạng thái lên sheet; `Tổng quan` cập nhật đếm.

Trạng thái job: `queued -> done | already | needs_email | failed`.
Trạng thái review: `pending -> recommended | filtered | removed | deleted`.

## Google Sheet

File: `1144j35xg59JXmQYG691iNPnjnxykJDmvQ7FR6LKJbpQ` (public writer, service account có quyền).

- `Tài khoản`: STT, tài khoản, **Tên profile**, mật khẩu, **Nhóm (VIP/Thường)**, Elite, ngày hit, trạng thái, số review, số ảnh, avatar, bạn bè, số lần login, số review đã đăng, map gần nhất, IP gần nhất, login cuối, review cuối, ghi chú. Tên lấy từ trang `user_details`; VIP khi Elite, hoặc ≥ 25 review, hoặc ≥ 10 review + ≥ 3 ảnh + avatar, hoặc ≥ 5 review + ≥ 5 ảnh.
- `Map`: chủ điền `Link map`, `Cần đăng`, `Ưu tiên` (`VIP`/`Thường`, trống = không ràng buộc), `Nội dung (JSON)`, `Rating`; tool điền `Đã đăng`, `Còn lại`, `Trạng thái`.
- `Phân phối`: map ↔ account, trạng thái gán, encid.
- `Review`: encid, map, account, ngày đăng, trạng thái, link `hrid`, verify cuối.
- `Tổng quan`: đếm account hit/valid/dead, slot cần/đã đăng/còn lại, review sống/bị lọc.
- `Nhật ký`: mọi bước.

Chủ chỉ cần thêm dòng vào `Map`, để trống `Trạng thái`. Tool tự chia account `valid` chưa review map đó, ưu tiên `VIP` trước.
`texts` là JSON array: `[{"text":"...","rating":5}]` hoặc `["text 1","text 2"]`. Số phần tử phải >= `count`; thiếu thì tool đăng phần có và ghi chú. Để trống thì `cycle` gọi DeepSeek V4.1 Flash sinh đủ; `--no-gen` để tắt.

## An toàn

- 1 account = 1 review/business (Yelp trả `CANNOT_CREATE_REVIEW_UPDATE`).
- Token captcha phải mint và dùng cùng IP; mỗi chunk buộc `-sessid-`.
- 403/429 -> bỏ IP ngay. Gate 000/407 -> đổi proxy.
- `link` (Yelp đòi xác nhận) -> `needs_email`, không retry mù.
- Account bị gate sau ~4 lần login/20 phút; đừng xoay một account qua nhiều IP.

Chi tiết vận hành: `SKILL.md`. Cài máy mới: `SETUP.md`.
