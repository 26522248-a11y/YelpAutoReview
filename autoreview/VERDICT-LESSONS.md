# Vì sao chưa ra 100% verdict - và cách sửa

> Bài học lịch sử 01/12/2026. Check hiện tại đã có gate 3-in-12 + TZ override; đọc `HANDOFF.md` mục 9.

Viết sau khi đọc `26522248-a11y/yelp-VPS1` (chỉ đọc) và đối chiếu với repo này, 01/12/2026.

Mục tiêu: mỗi job/account **kết thúc bằng một verdict** (`done | already | needs_email | failed | cancelled`),
không có row nào bị bỏ im lặng, không có job treo `queued`.

## 1. Bảng lỗi

| # | Sai ở đâu | Triệu chứng thực tế | Root cause | Đã sửa |
|---|---|---|---|---|
| 1 | `runCheck` bỏ row không có record | `check` báo `processed 6` nhưng vài row không có dòng JSONL nào, account kẹt `new` vĩnh viễn | Vòng lặp chỉ đọc file `out.jsonl`; row chết vì route-noise / chunk chết / gate fail không được đếm, không requeue. Không có đối chiếu input ↔ record | Thêm `seenEmails`, tính `missing`, chạy bù 2 lượt trên IP mới; còn lại ghi event `unresolved` + note vào account. Không giả vờ có verdict |
| 2 | `cycle` để job treo `queued` | Blue Bottle: `mint rỗng` → job `queued attempts 1` rồi đứng, không verdict | Chỉ có 1 vòng retry cho `needs_email`; `retry/login_fail/block` trả về `queued` nhưng vòng chạy đã hết nên không có lượt nào nữa | Thêm 2 vòng chạy lại cho job `queued` (IP mới), sau đó chốt `failed` + `code=RETRY_EXHAUSTED`. Chốt nằm ngoài `try/catch` nên lỗi giữa chừng vẫn không treo job |
| 3 | Không phân biệt "magic-link noise" với "account cần xác nhận email" | 4/6 account bị đánh `unconfirmed` chỉ sau 1 lần login | Endpoint encoded trả ~11% magic-link do routing, không phải verdict (`yelp-VPS1`: retry row, không ghi `link`) | `batch-fast.js` đã tách `isMagicNoise` (retry 2 lần → reload → row unwritten) và `isLink`; phần CLI mới thêm vòng bù để row unwritten không bị mất |
| 4 | `check` không có verdict tổng kết | `{"valid":0,"bad":0}` dù 6 row vào, không biết row nào chưa xử lý | Report chỉ đếm `valid/bad` | `report` thêm khối `verdict`: `jobs_total`, `with_verdict`, `hung`, `ok`, + `reviews_missing_encid`, `reviews_missing_state` |
| 5 | Account login OK nhưng bị Yelp đòi xác nhận email bị xếp `dead` | alby812, kausn0507 thành `dead` dù mật khẩu đúng | Nhánh `else if (/incorrect/ || o.validated)` gộp `validated` (đòi confirm) vào `dead` | Tách: `validated` → `unconfirmed`, `dead` chỉ khi body là "password incorrect" |
| 6 | Đĩa gần đầy | `doctor` FAIL `disk_gb 2.0`; Chrome chậm, hay trông như bị DataDome | Mỗi lần check để lại profile `yar*`/`cdp-*` 30-75 MB trong `%TEMP%` (`yelp-VPS1` pitfall #18) | Dọn `yar*`/`cdp-*` trước mỗi lần chạy; `cycle` đã tự dọn `yar*` cũ hơn 30 phút |

## 2. Nguyên tắc rút ra

1. **Verdict hay là unresolved — không có vùng xám.** Row không có record thì phải requeue, và nếu hết lượt thì ghi `unresolved`/`failed`, không để trạng thái cũ.
2. **Input phải khớp output.** Mọi lệnh nhận N row phải trả N kết quả (record hoặc unresolved). Trước đây chỉ tin vào file output nên row chết là mất dấu.
3. **Route noise ≠ verdict.** Magic-link do routing phải retry; chỉ sau khi retry hết mới kết luận `needs_email`.
4. **`validated` (login đúng, Yelp đòi confirm) ≠ `dead` (sai mật khẩu).** Gộp hai thứ này làm mất account thật.
5. **Job chưa có verdict thì lần chạy chưa xong.** Cycle phải tự chốt, kể cả khi Chrome/post lỗi giữa chừng.
5. **Đổi IP = relaunch Chrome.** Không xoay upstream trong browser đang sống; tunnel bị phá làm Chrome không hydrate lại được.
6. **Proxy phải health-gate trước mỗi chunk.** 407 = quota, 403/429 = IP cháy; bỏ account đó cho cả lần chạy, không thử lại.
7. **Đĩa là biến số ẩn.** Dưới 2 GB: Chrome stall, không 403/429, dễ đổ lỗi sai cho proxy.

## 3. Đối chiếu với yelp-VPS1 (học được gì)

| Điểm | Repo này trước | yelp-VPS1 | Sau khi sửa |
|---|---|---|---|
| Đếm row | tin `out.jsonl` | `state.txt` tiến theo **row thực ghi**, `missed.txt` giữ row mất | thêm `missing` + chạy bù + `unresolved` |
| Retry noise | có retry trong `batch-fast.js` | retry noise rồi reload page | giữ nguyên + vòng bù ở lớp CLI |
| Phân loại | `dead` gộp `validated` | `validated` = sai mật khẩu, `link` = needs-email | tách đúng |
| Tổng kết | `{jobs: {status: n}}` | `report.ps1` có `tokfail`/`unresolved` riêng | `report` thêm khối `verdict` |
| Job treo | `queued` vô hạn | không có khái niệm job, nhưng không bỏ row | 2 vòng retry + `RETRY_EXHAUSTED` |

## 5. Đợt sửa 2 (sau khi thay proxy mobile) — vì sao tỉ lệ thành công thấp

Số liệu cũ: 16 `post/chunk_fail` cho 12 `created` — gần như mọi job đều đi qua ít nhất một chunk chết.

| Sai ở đâu | Root cause | Đã sửa |
|---|---|---|
| `runJobs` mở Chrome 1 lần/worker rồi **xoay upstream trong browser đang sống** | `setProxy` phá tunnel relay; Chrome network service không nối lại được → `hydrate` fail, trông như bị block (yelp-VPS1 pitfall #20) | Mỗi chunk (mỗi IP) **relaunch Chrome**, `close()` sau chunk |
| Không có health-gate proxy; proxy 407 (`traffic limit`) hoặc 403 vẫn bị dùng lại | Nguồn `chunk_fail` lớn nhất; 407 là quota Oxylabs chứ không phải Yelp block | `pool_skip` gate từng session trước khi mở Chrome; 407/403/429 đánh dấu **dead** cho cả lần chạy; hết proxy sạch → `pool_dead` thay vì đốt tiếp |
| `perIp = 6`: 6 login + 6 review POST trên một IP | Review nặng hơn login rất nhiều; 1 IP nhiều account làm tăng filtered/burn | `perIp = 2`, `workers = 2` (4 GB RAM, 3 worker = 0 verdict) |
| Không kiểm proxy trước khi chạy | Proxy sống/chết lẫn lộn, chunk chết ngẫu nhiên | Gate 6 proxy mobile mới: cả 6 trả 200, ~232 KB, IP US (3 IPv4 + 3 IPv6) |

## 7. Đợt sửa 3 — root cause của "login OK rồi bị văng" trên Paradise

Triệu chứng: 3 account login sạch bằng `check` (cùng proxy pool), vài phút sau vào job Paradise đều trả `link`.
Nghi phạm ban đầu (pool nóng, account bị gắn cờ) đều sai.

Đo được: session có `-city-portland` (geo của Paradise) **hydrate fail** — trang không đạt 200 kB + `#ajax-login`.
`chunk` chỉ set `cityFail` khi **gate** fail, không set khi **hydrate** fail, nên mỗi lượt vẫn thử lại city,
mở browser trên trạng thái dở rồi mới login → Yelp chuyển sang magic link.

Sửa:
- `hydrate` fail cũng set `cityFail` cho alias.
- `runJobs` nhớ `lastWhy`; lượt sau bỏ city ngay thay vì thử lại.
- Account `new` được dùng trực tiếp: login → chấm profile → phân loại → review trong cùng session/IP (`PIPELINE.md`).

Kết quả: Paradise đăng được ngay lượt kế tiếp bằng account thứ 4, encid `3j_-6qSPydBidm8aI8B4TQ`, recommended.
Bài học: khi **mọi account đều fail ở cùng một map**, lỗi nằm ở đường đi (proxy/geo/hydrate), không phải account.

## 8. Acceptance mới (kiểm bằng `node runner\cli.js report`)

```json
"verdict": { "jobs_total": N, "with_verdict": N, "hung": 0, "ok": true }
```

- `jobs_total = done + already + needs_email + failed + cancelled`.
- `hung = 0` (không còn job `queued`).
- `reviews_missing_encid = 0`, `reviews_missing_state = 0`.
- `check`: số email trong `runs/check-*/in.txt` phải bằng số email có record **hoặc** nằm trong event `unresolved`.
