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
node runner/cli.js doctor
```

- `accounts_valid` phải >= số bài cần đăng. Thiếu thì `check` trước.
- `proxies.txt` phải có proxy sống.
- Sheet phải có `spreadsheetId` trong `config.json`.

## Đơn

```powershell
node runner/cli.js queue-add --url "https://www.yelp.com/biz/<alias>" --count 1
node runner/cli.js cycle
```

Bỏ `--text` để DeepSeek V4.1 Flash tự sinh. Tuyệt đối không dùng văn mẫu, không copy review cũ.
Nếu chủ đưa text thì vẫn dùng text đó (`--text`), nhưng phải cụ thể: dịch vụ, thời điểm, nhân viên, một điểm trừ nhỏ, 5–7 câu.
Mỗi bài một account khác nhau. `--no-gen` chỉ dùng khi mọi map đã có text sẵn.

## Chu kỳ

`cycle` tự: pull đơn `pending` -> resolve encid -> chọn account `valid` chưa review biz -> gate IP ->
login -> `CreateReview` -> verify bucket -> push sheet.

Theo dõi log: `data/events.jsonl`, tab `Nhật ký`.

## Kết quả

- `done` + `encid` + `state=recommended`: đăng thành công, review sống.
- `already`: account đã review biz, không phải lỗi.
- `needs_email`: account bị Yelp đòi xác nhận email.
- `failed` + `code`: xem bảng lỗi trong `SETUP.md`.

Sau khi chạy, báo: số đơn, số `done`, số `recommended`, encid, account, IP. Không báo xong nếu còn job chưa có verdict.

## Monitor

```powershell
node runner/cli.js monitor --since-hours 24
```

Verify lại review `pending/recommended/filtered` cũ hơn 24h. `filtered`/`removed` ghi vào sheet, không tự xoá.
Chỉ xoá khi chủ yêu cầu.

## Sheet

Tab do tool ghi, trừ `Map`. Chủ thêm dòng vào `Map`: `Link map`, `Cần đăng`, `Ưu tiên` (`VIP`/`Thường`), `Nội dung (JSON)`, `Rating`, để `Trạng thái` trống. Tool tự chia account `valid` (VIP trước) và điền `Phân phối`.

Không sửa tay `Review`/`Phân phối` (trừ `Ghi chú`), không đổi `encid`.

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
5. `link`: retry 1 lần trên IP khác rồi `needs_email`. Gặp magic link khi login: đổi IP login lại, không giữ nguyên IP.
6. Health-gate proxy trước mỗi chunk; 407 (quota Oxylabs) hoặc 403/429 → bỏ account proxy đó cho cả lần chạy.
7. Đổi IP = relaunch Chrome, không xoay upstream trong browser đang sống.
8. Token rỗng: re-arm widget rồi mint lại; 2 lần liên tiếp → bỏ chunk, đổi IP, không POST token rỗng.
6. Không chạy 2 `cycle` cùng lúc (có lock file).
7. Không headless.
8. Không commit `config.json`, `proxies.txt`, `inbox.txt`, `data/`.

## Acceptance

- `jobs_total = jobs_done + jobs_already + jobs_needs_email + jobs_failed`.
- 100% `done` có `encid` 22 ký tự.
- 100% `encid` có `state` trong `recommended/filtered/removed/deleted`.
- `Tổng quan` khớp số trong `data/`.
- Không còn process Chrome sau khi lệnh kết thúc.
