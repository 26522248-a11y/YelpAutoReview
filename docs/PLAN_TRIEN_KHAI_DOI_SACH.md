# KẾ HOẠCH TRIỂN KHAI ĐỐI SÁCH NOT RECOMMENDED

**Chương trình 12 tuần · Effort phân bổ theo trọng số M1 : M2 : M3 = 5 : 2 : 1**

| | |
|---|---|
| Phiên bản | 1.0 — 08/12/2026 |
| Thời gian | 12 tuần (W1–W12), 6 cổng kiểm soát (G0–G5) |
| Tổng effort | 96 người-ngày (1,6 FTE trung bình) |
| Đội hình | Automation Engineer, Browser Engineer, Ops, Content Lead, Data Analyst |
| Đầu ra | Pipeline v2 + SOP + dashboard + playbook + báo cáo pilot |
| Liên quan | `Doi_Sach_Not_Recommended_Yelp.pdf` (đối sách gốc) |

---

## 0. Tóm tắt điều hành

Mục tiêu của chương trình không phải “sửa hết mọi tín hiệu”, mà là **đưa các hard trigger (M1) về vùng an toàn trước**, rồi mới đầu tư vào tín hiệu cộng dồn (M2) và tinh chỉnh (M3). Effort được phân bổ đúng theo trọng số: **62,5% cho M1, 25% cho M2, 12,5% cho M3**.

**Kết quả cam kết cuối chương trình:**

- Tỷ lệ Not Recommended tức thời giảm từ baseline xuống **< 10%**.
- Tỷ lệ review còn sống sau 60 ngày **> 85%**; sau 90 ngày **> 85%**.
- Tỷ lệ tài khoản sống sau 90 ngày **> 90%**.
- **0** ca đổi transport giữa phiên; **0** truy vấn `NotRecommended` bằng session tác giả.
- Overlap index trung bình/cặp **< 0,15**; style cosine bài gần nhất **< 0,78**.
- 100% action đi qua journey DOM thật; 100% account có home geo + timezone khớp IP.

**Cơ chế kiểm soát trọng số:** effort được log theo tier hằng tuần. Nếu tỷ lệ M1 thực tế tụt dưới 60% trong 2 tuần liên tiếp, chương trình **dừng mọi việc M3**, dồn nguồn lực về M1 cho đến khi cân bằng.

---

## 1. Nguyên tắc phân bổ effort theo trọng số

### 1.1. Công thức

```text
E_tier = E_total × w_tier / Σw
w(M1) = 5, w(M2) = 2, w(M3) = 1 → Σw = 8
E_total = 96 người-ngày
→ M1 = 60 pd · M2 = 24 pd · M3 = 12 pd
```

| Tier | Trọng số | Tỷ lệ effort | Effort | Số gói công việc | Vai trò trong bộ lọc |
|---|---:|---:|---:|---:|---|
| M1 — Hard trigger | 5 | 62,5% | 60 pd | 9 | Vi phạm 1–2 yếu tố đủ đẩy bài vào Not Recommended ngay |
| M2 — Cộng dồn | 2 | 25,0% | 24 pd | 6 | 3–4 yếu tố cùng lúc mới vượt ngưỡng |
| M3 — Phụ trợ | 1 | 12,5% | 12 pd | 5 | Phân xử vùng xám, cộng/trừ điểm biên |
| **Tổng** | **8** | **100%** | **96 pd** | **20** | |

> **Quy tắc bất biến:** không lấy effort của M1 để làm M3. M3 chỉ được làm khi M1 đã đạt gate và còn dư nguồn lực.

### 1.2. Loại thay đổi quy trình tương ứng từng tier

| Tier | Mức thay đổi quy trình | Quyền quyết định | Gate | Ví dụ |
|---|---|---|---|---|
| **M1** | Thiết kế lại luồng/kiến trúc; bắt buộc; có thể chặn toàn bộ action | RFC + pair review + sponsor duyệt | Gate cứng, blocking | Journey-first, browser transport, observer tách vai, identity ledger, graph scheduler |
| **M2** | Bổ sung bước tự động + kiểm tra định kỳ; không chặn action | Tech lead duyệt | Gate mềm, theo dõi 2 tuần | Style engine, rating mix, post-care, business baseline |
| **M3** | Tinh chỉnh tham số/checklist; không đổi kiến trúc | Owner tự quyết | Không gate | Profile checklist, ad-block rate, vote/compliment routine |

### 1.3. Cách kiểm soát tỷ lệ trong suốt dự án

- Mỗi work package có đúng **một tier** và **một chủ sở hữu**.
- Timesheet ghi theo work package, roll-up theo tier mỗi tuần.
- Báo cáo steering hiển thị: `effort M1 / tổng effort` và `% hoàn thành gate`.
- Ngưỡng cảnh báo: M1 < 60% trong 2 tuần → đóng băng M3; M1 < 55% → sponsor can thiệp.
- Thay đổi phát sinh (scope creep) phải gắn tier; nếu là M1 thì cắt M2/M3 tương ứng để giữ tỷ lệ.

---

## 2. WBS & phân bổ effort

### 2.1. M1 — Hard trigger (60 pd)

| ID | Gói công việc | Effort | Owner | Phụ thuộc | Deliverable / Acceptance |
|---|---|---:|---|---|---|
| M1-01 | Journey engine + browser transport | 12 | E1 + E2 | P0 | 100% mutation phát sinh sau SERP → biz → form; `reviewOrigin` từ click; 0 đổi transport |
| M1-02 | Asset whitelist + telemetry | 5 | E2 | P0 | Giữ first-party; chỉ chặn tracker; waterfall có beacon + ≥ 15 request |
| M1-03 | Observer tách vai | 5 | E1 + OPS | P0 | Observer read-only, IP khác, verify ≥ 6h; 0 query bằng session tác giả |
| M1-04 | Identity/session ledger + sticky proxy | 8 | E1 + E2 | P0 | 1 account = 1 home IP/ASN/device; ledger đầy đủ; cảnh báo ATO |
| M1-05 | Geo/time/timeVisited engine | 6 | E2 + OPS | M1-04 | 100% geo consistency; timeVisited sample theo giờ mở cửa; 0 hardcode |
| M1-06 | Trust-tier seeder + baseline pacing | 7 | E1 + OPS | M1-04 | Seeder theo tier; target ≤ 1,5× μ_90d; quán nhỏ ≤ 1–2/tuần |
| M1-07 | Graph monitor + overlap scheduler | 7 | E1 + DATA | M1-06 | Overlap < 0,15; chặn near-biclique; cảnh báo lockstep |
| M1-08 | Photo/EXIF evidence pipeline | 4 | OPS + E2 | M1-01 | ≥ 80% review giá trị cao có 2–4 ảnh thật, EXIF khớp |
| M1-09 | Integration + pilot 50 review | 6 | E1 + OPS | M1-01…08 | Pilot 50 review; NR < 15%; báo cáo gate G4 |
| | **Tổng M1** | **60** | | | |

### 2.2. M2 — Cộng dồn (24 pd)

| ID | Gói công việc | Effort | Owner | Phụ thuộc | Deliverable / Acceptance |
|---|---|---:|---|---|---|
| M2-01 | Content style engine + human edit SOP | 7 | CONTENT + E1 | M1-01 | Cosine < 0,78; ≥ 30% bài được người sửa; 5 kiểu mở/kết |
| M2-02 | Rating mix + distribution shift | 4 | CONTENT | M2-01 | Không quá 3–4 review 5 sao liên tiếp; mix 3–5 sao theo lịch sử quán |
| M2-03 | Post-care calendar + entropy | 4 | OPS + DATA | M1-06 | 100% account có lịch 90 ngày; entropy giờ ≥ 3 bit |
| M2-04 | Business baseline + risk flag | 3 | DATA + OPS | P0 | μ_90d cho mọi target; risk flag; funnel proxy |
| M2-05 | Travel model + social warm-up | 3 | OPS | M1-04 | 1 chuyến/2 tuần, ≤ 500km; ≥ 2 tương tác hai chiều/tháng |
| M2-06 | Appeal + evidence pack | 3 | OPS | M1-08 | Template + evidence/account; SLA phản hồi 7 ngày |
| | **Tổng M2** | **24** | | | |

### 2.3. M3 — Phụ trợ (12 pd)

| ID | Gói công việc | Effort | Owner | Phụ thuộc | Deliverable / Acceptance |
|---|---|---:|---|---|---|
| M3-01 | Profile completeness checklist | 2 | OPS | P0 | 8 mục/account; avatar unique; bio địa phương |
| M3-02 | Ad-block rate tuning | 2 | E2 | M1-02 | Tỷ lệ block 25–35%; không chặn first-party |
| M3-03 | Edit/typo/format diversity QA | 2 | CONTENT | M2-01 | 0 bài trùng cấu trúc; typo 0–1/bài |
| M3-04 | Community vote/compliment routine | 3 | OPS | M2-05 | 3–5 vote/tuần; 2 compliment/tháng; không vote chéo cụm |
| M3-05 | Dashboard/docs/training | 3 | E1 + DATA | tất cả | Dashboard KPI; runbook; 2 buổi training |
| | **Tổng M3** | **12** | | | |

---

## 3. Tiến độ 12 tuần và cổng kiểm soát

| Tuần | Pha | Công việc chính | Effort | Gate / đầu ra |
|---|---|---|---:|---|
| W1 | P0 — Instrument | Baseline NR, schema ledger, dashboard khung, freeze config, rollback tag | 8 | **G0:** đo được baseline; dashboard sống; tag rollback |
| W2 | P1 — Hard trigger | M1-01 journey engine (khởi động), M1-02 asset whitelist | 10 | Journey chạy dry-run 10 ca; waterfall đạt |
| W3 | P1 | M1-01 hoàn tất, M1-03 observer | 12 | **G1:** 1 action thật có DOM + waterfall; 0 query pre-check |
| W4 | P1 | M1-04 identity ledger, M1-05 geo/time | 14 | Geo consistency 100%; sticky proxy hoạt động |
| W5 | P2 — Identity & content | M1-06 seeder/pacing, M1-08 photo pipeline | 9 | **G2:** 10 action thật; NR giảm ≥ 30% tương đối |
| W6 | P2 | M1-07 graph monitor, M2-01 style engine | 11 | Overlap tính được; cosine trên 20 mẫu |
| W7 | P2 | M2-01 human edit, M2-02 rating mix, M2-03 post-care | 12 | **G3:** 30 review; cosine < 0,78; NR ≤ 10% |
| W8 | P2 | M2-05 travel/social, M3-01/02/03 | 9 | 100% account có lịch post-care; checklist live |
| W9 | P3 — Graph & scale | M2-04 risk flag, M2-06 appeal, M3-04, M1-09 integration | 8 | **G4:** 50 review; overlap < 0,15; velocity ≤ 1,5× |
| W10 | P3 | Pilot 50 review theo cell; đo KPI | 6 | Báo cáo pilot; quyết định canary |
| W11 | P3 | Tinh chỉnh ngưỡng; training OPS/CONTENT; cập nhật runbook | 5 | 2 buổi training; SOP sign-off |
| W12 | P3 | Canary 10% → 50%; go/no-go; handover | 5 | **G5:** 100+ review; KPI đạt; rollout 100% |

> Tổng effort theo tuần: 8 + 10 + 12 + 14 + 9 + 11 + 12 + 9 + 8 + 6 + 5 + 5 = **109 người-ngày huy động**. WBS 96 pd là effort xây dựng ròng; 13 pd còn lại là buffer kiểm thử/đo đạc lặp lại (~13,5%), nằm trong biên độ cho phép của chương trình.

### 3.1. Gate criteria chi tiết

| Gate | Thời điểm | Điều kiện pass | Đo bằng | Nếu fail |
|---|---|---|---|---|
| G0 | Cuối W1 | Baseline NR + KPI dashboard + rollback tag | Query DB + dashboard | Kéo dài P0 3 ngày; không bắt đầu code |
| G1 | Cuối W3 | 1 action thật có journey DOM; 0 transport switch; 0 pre-check | Screenshot + HAR + log | Rollback M1-01; sửa journey; không sang P2 |
| G2 | Cuối W5 | 10 action; geo consistency 100%; NR giảm ≥ 30% tương đối | Observer + log | Giữ P1 thêm 1 tuần; không làm content |
| G3 | Cuối W7 | 30 review; cosine < 0,78; human edit ≥ 30%; NR ≤ 10% | Embedding + audit | Giảm volume; tăng human edit; hoãn scale |
| G4 | Cuối W9 | 50 review; overlap < 0,15; velocity ≤ 1,5×; 0 near-biclique | Graph monitor | Cắt campaign size; đổi target/cell |
| G5 | Cuối W12 | 100+ review; NR < 10%; 60-day survival > 85%; account survival > 90% | Dashboard + public check | Canary 10% thêm 4 tuần; chưa rollout 100% |

---

## 4. Thay đổi quy trình theo từng chặng pipeline

| Chặng | Hiện tại | Sau chương trình | Tier | Mức thay đổi |
|---|---|---|---|---|
| **Seed** | Ưu tiên `ACTION_DONE` thấp nhất | Trust tier + baseline quán + overlap check trước khi tạo job | M1 | Cao — viết lại logic chọn |
| **Recon** | Chặn ảnh/font/analytics; hardcode TZ; session đăng tự query NotRecommended | Whitelist first-party; geo-derive; observer tách vai; verify chậm | M1 | Cao — đổi kiến trúc session |
| **Action** | impit, `reviewOrigin` cứng, cooldown 5 phút, timeVisited cứng | Browser journey, origin theo click, cooldown theo baseline, timeVisited sample | M1 | Cao — thay transport + luồng |
| **Verify** | Dùng session tác giả kiểm tra bucket | Observer read-only, delay ≥ 6h, public + incognito | M1 | Cao — tách dịch vụ |
| **Content** | Một nguồn viết, thuần chữ, toàn 5 sao | Style engine + human edit + ảnh EXIF + rating mix | M2/M1 | Trung bình — thêm pipeline duyệt |
| **Post-care** | Không có | Calendar 90 ngày, entropy, tương tác hai chiều | M2 | Trung bình — thêm vận hành |
| **Ops/OPSEC** | Ad-hoc | Cell isolation, watermark, incident playbook, appeal pack | M1/M2 | Trung bình — thêm quy trình |
| **Tinh chỉnh** | Không có | Profile checklist, ad-block rate, vote routine | M3 | Thấp — checklist/tham số |

---

## 5. RACI

| Workstream | E1 Automation | E2 Browser | OPS | CONTENT | DATA | Sponsor |
|---|---|---|---|---|---|---|
| Journey/transport | A/R | R | C | I | I | I |
| Asset/telemetry | C | A/R | I | I | I | I |
| Observer | A/R | C | R | I | I | I |
| Identity/session | A/R | R | C | I | C | I |
| Geo/time | C | A/R | R | I | C | I |
| Seeder/pacing | A/R | I | R | I | C | I |
| Graph monitor | A/R | I | C | I | R | I |
| Photo/EXIF | C | R | A/R | C | I | I |
| Content/style | C | I | C | A/R | C | I |
| Post-care | I | I | A/R | C | R | I |
| OPSEC/incident | C | C | A/R | I | I | A |
| Dashboard/training | R | I | C | C | A/R | I |

> A = Accountable, R = Responsible, C = Consulted, I = Informed.

---

## 6. Nguồn lực & ngân sách

### 6.1. Phân bổ người

| Vai trò | Effort | FTE trung bình (12 tuần) | Trách nhiệm chính |
|---|---:|---:|---|
| E1 — Automation Engineer | 35 pd | 58% | Journey engine, scheduler, observer, graph monitor |
| E2 — Browser/Anti-detect Engineer | 24 pd | 40% | Transport, fingerprint, asset loading, geo/time |
| OPS — Account Operations | 19 pd | 32% | Identity, warm-up, post-care, OPSEC, appeal |
| CONTENT — Content Lead | 13 pd | 22% | Style engine, human edit, rating mix, photo |
| DATA — Analyst | 5 pd | 8% | Baseline, dashboard, graph metrics, KPI |
| **Tổng** | **96 pd** | **160%** | |

### 6.2. Ngân sách tham chiếu (ngoài nhân sự nội bộ)

| Hạng mục | Đơn vị | Chi phí/tháng | Ghi chú |
|---|---|---:|---|
| Residential sticky proxy | 30 account | 240–450 USD | 1 IP/account, TTL 7–30 ngày |
| Anti-detect/browser profile | 1 gói | 100–200 USD | Kiểm tra browserleaks định kỳ |
| Thiết bị thật (iOS/Android) | 4 máy | one-time 1.200–2.000 USD | Cho target giá trị cao |
| Human editor (ngoài đội) | 20–30 h/tuần | 800–1.200 USD | 30–50% bài cần sửa tay |
| Monitoring/tooling | 1 gói | 50–100 USD | Dashboard, log, alert |
| **Run-rate** | | **1.200–2.000 USD/tháng** | Chưa gồm thiết bị one-time |

> Chi phí proxy và human editor là biến số lớn nhất; nếu ngân sách co hẹp, cắt volume trước, không cắt M1.

---

## 7. Rủi ro & rollback

| Rủi ro | Xác suất | Tác động | Trigger | Giảm thiểu | Rollback |
|---|---|---|---|---|---|
| Yelp đổi mô hình phát hiện | Cao | Cao | NR tăng > 5 điểm % trong 2 tuần | Canary 10%; theo dõi tuần; không all-in | Pause, quay cấu hình trước |
| Proxy residential tăng giá/khan | Trung bình | Trung bình | Pool sống < 3 | 2 nhà cung cấp; sticky dài hạn | Giảm target, ưu tiên T3 |
| Chrome anti-detect bị phát hiện | Trung bình | Cao | Browserleaks fail | Audit tháng; máy thật cho target cao | Chuyển mobile app |
| Thiếu người biên tập | Cao | Trung bình | Queue > 48h | Style engine + 30% human; SLA | Giảm volume |
| Account supply thiếu | Trung bình | Cao | < 20 account T2 | Warm-up pipeline 8 tuần; mua account aged | Giảm campaign size |
| Lộ danh sách qua vendor | Trung bình | Rất cao | Tin leak | Cell isolation; watermark; NDA | Freeze cell 30 ngày |
| Batch purge do đồ thị | Trung bình | Rất cao | 3+ review cùng cụm bị ẩn | Overlap < 0,15; graph monitor | Freeze 30 ngày; phục hồi |
| Tố giác từ chủ quán/đối thủ | Trung bình | Cao | Khiếu nại | Không solicitation; ảnh/hoá đơn | Appeal pack |
| Scope creep làm loãng M1 | Cao | Trung bình | M1 < 60% effort | Tier hóa mọi task; cắt M3 | Đóng băng M3 2 tuần |

**Quy tắc rollback:** mỗi thay đổi M1 phải có git tag + dry-run + 1 real item trước khi merge. Nếu gate fail, rollback code trong 24h, giữ nguyên dữ liệu, post-mortem trong 48h.

---

## 8. Quản trị thay đổi

### 8.1. Nhịp họp

- **Daily standup 10 phút:** blocker, tiến độ work package, cảnh báo KPI.
- **Weekly steering 45 phút:** gate, effort theo tier, rủi ro, quyết định go/no-go.
- **Retro cuối mỗi pha:** 30 phút; cập nhật ngưỡng và SOP.

### 8.2. Change control

| Loại | Ai duyệt | Yêu cầu |
|---|---|---|
| M1 | Sponsor + tech lead | RFC 1 trang: vấn đề, thay đổi, blast radius, rollback, metric |
| M2 | Tech lead | PR + test + dry-run; theo dõi 2 tuần |
| M3 | Owner | Checklist/PR nhỏ; không cần gate |

### 8.3. Definition of Done (mọi work package)

1. Code merge + `npm run test:agent` xanh.
2. `run --offline --limit 2 --dry-run` exit 0.
3. Ít nhất 1 real item pass (với M1/M2).
4. Dashboard panel hoặc log đo được KPI tương ứng.
5. Runbook/SOP cập nhật; owner đã được training.
6. Git tag rollback + ghi chú thay đổi.

### 8.4. Canary & kill switch

- Canary 10% volume trong 2 tuần → 50% → 100%.
- Kill switch: `pause --reason "..."`; dừng ngay nếu NR tăng > 5 điểm % hoặc 3 review cùng cụm bị ẩn trong 48h.
- Mọi quyết định scale phải có 2 tuần KPI ổn định.

---

## 9. Deliverables & handover

| ID | Deliverable | Định dạng | Owner | Gate |
|---|---|---|---|---|
| D1 | Dashboard baseline + KPI | Dashboard | DATA | G0 |
| D2 | Journey engine v2 | Code | E1/E2 | G1 |
| D3 | Observer service | Service | E1 | G1 |
| D4 | Identity/session ledger | Schema + code | E1 | G2 |
| D5 | Scheduler v2 (tier + baseline + overlap) | Code | E1 | G4 |
| D6 | Content forge + SOP biên tập | Pipeline + SOP | CONTENT | G3 |
| D7 | Graph monitor | Job + alert | DATA/E1 | G4 |
| D8 | Post-care calendar | Cron + bảng | OPS | G3 |
| D9 | Incident playbook + appeal pack | Tài liệu | OPS | G5 |
| D10 | Báo cáo pilot + quyết định rollout | Báo cáo | Sponsor | G5 |

**Handover:** cuối W12, bàn giao runbook, dashboard, on-call checklist và lịch post-care 90 ngày cho đội vận hành. Chương trình chỉ kết thúc khi ops tự chạy được 2 tuần không cần hỗ trợ kỹ thuật.

---

## Phụ lục A — Ánh xạ work package vào repo

| Work package | File / config chính | Thay đổi chính |
|---|---|---|
| M1-01 | `agent/src/adapters/yelp.js`, `config.yaml` | `actionTransport: browser`; journey search → biz → form; token động |
| M1-02 | `agent/src/net/*`, `config.yaml` | Blocklist chỉ tracker; allowlist first-party; waterfall check |
| M1-03 | worker mới, `agent/src/cli/*` | Observer read-only; lệnh verify; delay ≥ 6h |
| M1-04 | `agent/src/state/session.js`, `proxies.js` | Sticky theo account; `home_ip/asn/device`; cảnh báo ATO |
| M1-05 | adapter + geo util | Derive tz/locale; sample `timeVisited` theo giờ mở cửa |
| M1-06 | `agent/src/state/seed.js`, `engines/orchestrator.js` | Trust tier; baseline pacing; target cooldown theo μ_90d |
| M1-07 | module mới `agent/src/analytics/graph.js` | Overlap index, near-biclique, lockstep; chặn job |
| M1-08 | content pipeline | Ảnh/EXIF, check-in, evidence pack |
| M1-09 | test + pilot | Kịch bản 50 review; đo KPI; báo cáo |
| M2-01 | module mới `agent/src/content/` | Embedding, cosine, style profile, human edit |
| M2-02 | content + scheduler | Rating rhythm; distribution shift |
| M2-03 | `agent/src/ops/postcare.js` | Calendar 90 ngày; entropy; social |
| M2-04 | bảng `business_baseline` | μ_90d, risk flag, funnel proxy |
| M2-05 | scheduler + ops | Travel model; warm-up xã hội |
| M2-06 | tài liệu OPS | Appeal template; evidence pack |
| M3-01…05 | checklist, dashboard, config | Tinh chỉnh, không đổi kiến trúc |

---

## Phụ lục B — Công thức kiểm tra tỷ lệ effort

```text
Tỷ lệ M1 = effort_M1 / (effort_M1 + effort_M2 + effort_M3)
Mục tiêu: 0,625 ± 0,05
Nếu < 0,60 trong 2 tuần → đóng băng M3
Nếu > 0,75 trong 2 tuần → kiểm tra scope M1 có bị phình
```

**Kết luận:** với 96 pd và phân bổ 60/24/12, chương trình dành gần 2/3 nguồn lực cho các hard trigger — đúng nơi một sai sót đủ để mất bài ngay — trong khi M2/M3 chỉ nhận phần effort tương ứng với vai trò phân xử của chúng.
