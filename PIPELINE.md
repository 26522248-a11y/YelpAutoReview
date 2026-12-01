# Pipeline — thiết kế hiện tại (01/12/2026)

Một câu: **mỗi account chỉ login 1 lần, trong đúng 1 IP, rồi đi thẳng login → profile → phân loại → review → verify**, và mọi job kết thúc bằng verdict.

## Luồng

```
cycle
 ├─ sheet-pull                (đơn mới từ tab Map)
 ├─ plan                      queue pending/running → job {account, text, biz}
 │    pool = account valid  →  hết thì lấy 'new' (login luôn trong chunk)
 ├─ prefetchTexts             LLM sinh text còn thiếu (không mẫu, không lặp)
 └─ runJobs  (per chunk = 1 IP)
      ├─ pool-gate proxy        200 + >100k ? dùng : 407/403/429 → dead cả run
      ├─ relaunch Chrome        đổi IP = browser mới (không xoay upstream)
      ├─ prepare /login/        >200k + #ajax-login + hcaptcha
      ├─ arm + mint             widget của trang; rỗng → re-arm; rỗng 2 lần → bỏ IP
      ├─ login                  sai pass → dead | link → needs_email | ok →
      ├─ profile                chấm ngay: reviews/photos/friends/avatar/elite → class VIP|Thường
      ├─ mint + CreateReview    cùng IP, cùng session
      └─ verdict                done(encid) | already | needs_email | failed
 ├─ retry queued 2 vòng (IP mới) → còn lại failed RETRY_EXHAUSTED
 ├─ verifyList                đọc lại review → recommended/filtered/removed
 └─ sheet-push                Tài khoản / Map / Phân phối / Review / Tổng quan
```

## Vì sao gọn hơn trước

| Trước | Sau |
|---|---|
| `check` login → logout → `cycle` login lại = 2 lần login/account | 1 lần login, dùng luôn cho review |
| Account phải `valid` mới được dùng | `new` cũng dùng được, login xong tự phân loại |
| Không biết hạng account khi chọn map VIP | Profile chấm trong chunk, ghi `class` ngay sau login |
| City proxy fail → retry mù 3 lần | Hydrate fail là set `cityFail`, lượt sau bỏ city |
| Job `queued` treo vô hạn | 2 vòng retry → `failed/RETRY_EXHAUSTED` |
| Row check không có record bị mất | Chạy bù 2 lượt, còn lại `unresolved` |

## Vì sao nhanh hơn

- 1 gate + 1 lần mở Chrome cho **2 job/IP** (`perIp=2`), thay vì mở browser theo worker rồi xoay IP trong browser (hay hỏng).
- Gate **một lần/chunk**: CLI gate đúng session (kèm city) rồi `chunk()` chạy `skipGate`, không gate lại.
- Bỏ gọi dịch vụ IP mỗi chunk khi map đã có geo (city/tz lấy từ review).
- `check` chia list theo số worker (≤250/chunk) nên 2 lane chạy song song.
- Dọn `%TEMP%` + đọc dung lượng đĩa bằng Node (`fs.statfsSync`), không spawn PowerShell.
- Chỉ đăng khi proxy đã qua health-gate → không đốt 15 giây launch Chrome trên IP chết.
- Song song 2 worker (máy 4 GB), mỗi worker 1 Chrome.

## Vì sao ổn định hơn

- Verdict là hợp đồng: `jobs_total = done + already + needs_email + failed + cancelled`, `hung = 0`.
- Mọi nhánh lỗi đều có chỗ ghi: `gate`, `pool_skip`, `hydrate`, `mint_empty`, `chunk_fail`, `unresolved`.
- `cityFail` chặn đúng cái bug từng làm 5 account liên tiếp bị `link` trên Paradise: proxy city Portland hydrate fail → browser ở trạng thái dở, login bị đẩy sang magic link.
- Không headless, không tách IP mint/POST, 1 account = 1 review/business.

## Lệnh

```powershell
node runner\cli.js cycle --dry     # xem plan
node runner\cli.js cycle           # chạy, mỗi job in 1 dòng verdict
node runner\cli.js report          # kiểm acceptance
node runner\cli.js sheet-push      # đẩy sheet
```

`check` chỉ còn để kiểm list account hàng loạt (không bắt buộc trước khi review).
