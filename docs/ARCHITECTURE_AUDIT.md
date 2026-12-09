# KIẾN TRÚC HỆ THỐNG — TÀI LIỆU AUDIT

**Mục đích:** mô tả đầy đủ kiến trúc, luồng quyết định và các bất biến của pipeline để audit vận hành.
**Phạm vi:** `agent/` (pipeline chính), `pipeline/lib/loginfarm.js` (browser/login), `config.yaml`.
**Ngày:** 09/12/2026 · Phiên bản schema: **v5**

---

## 0. Cách đọc tài liệu

Mỗi mục nêu: thành phần → ai ghi/đọc → quyết định ở đâu → bất biến → cách kiểm chứng. Những chỗ có thể audit bằng lệnh CLI đều ghi kèm lệnh.

---

## 1. Sơ đồ tiến trình và ranh giới tin cậy

```
┌──────────────────────────────┐        HTTP 127.0.0.1:4789        ┌────────────────────┐
│  CLI (one-shot)              │ ───────────────────────────────►  │  Daemon 24/7       │
│  node agent/bin/cli.js ...   │  /status /health /metrics         │  agent/bin/daemon  │
│  - seed / recon / act / run  │  /pause /resume /reload /stop     │  - slot pool       │
│  - identity/graph/content... │ ◄───────────────────────────────  │  - telemetry 300s  │
└──────────────┬───────────────┘                                   │  - maintenance 03h │
               │                                                   └─────────┬──────────┘
               │  SQLite WAL (agent/data/bridge.db) + lock file              │
               └──────────────────────────┬──────────────────────────────────┘
                                          │
                          ┌───────────────┴────────────────┐
                          │  Chrome instances (per task)   │
                          │  relay HTTP → proxy → Yelp     │
                          └────────────────────────────────┘

┌──────────────────────┐   heartbeat.json   ┌────────────────────────────┐
│ Watchdog (ngoài)     │ ◄───────────────── │ Daemon ghi heartbeat 30s   │
│ kill tree + restart  │                    └────────────────────────────┘
└──────────────────────┘
```

| Thành phần | Vai trò | Ghi DB | Ghi chú an toàn |
|---|---|---|---|
| CLI one-shot | seed/recon/act/run + lệnh audit | Có (qua `Bridge`) | Từ chối chạy batch khi daemon đang sống; tuân thủ lock |
| Daemon | chạy liên tục, pool slot, maintenance | Có | Giữ độc quyền lock `daemon.lock` |
| Watchdog | phát hiện treo, kill cây tiến trình, restart | Không (chỉ đọc heartbeat/lock) | Không can thiệp dữ liệu |
| Chrome | thực thi phiên web | Không | Mỗi task một profile riêng, tự chết theo parent |
| Relay | HTTP local → proxy | Không | Không ghi log payload |

**Bất biến:** chỉ có một tiến trình được chạy batch tại một thời điểm (single-writer lock). `status/health/inspect/identity/...` là read-only, không lock.

---

## 2. Nguồn sự thật và mô hình dữ liệu

`agent/data/bridge.db` (WAL) là nguồn sự thật duy nhất. Không có state ẩn trong RAM của daemon ngoài counters.

### 2.1. Bảng lõi

| Bảng | Ý nghĩa | Ai ghi | Khoá/idempotency |
|---|---|---|---|
| `items` | đơn vị công việc + trạng thái | seed, recon, action | `UNIQUE(account,target)`, `UNIQUE(idem_key)` |
| `accounts` | tài khoản + session đóng băng | seed, recon, action | `email` PK |
| `targets` | doanh nghiệp đích | seed, recon | `alias` PK |
| `events` | audit trail từng transition | mọi engine | autoincrement, đã redact |
| `runs` | kết quả từng batch | CLI | — |
| `outbox` | đồng bộ ngược legacy (tuỳ chọn) | action | `state`,`next_at` |
| `kv` | cờ nội bộ | bridge | key/value |

### 2.2. Bảng v5 (lớp chống phát hiện)

| Bảng | Ý nghĩa | Ai ghi | Ghi chú |
|---|---|---|---|
| `account_identity` | tier, home geo, device, hidden_rate, ASN history | seed, CLI, action | insert-only; không reset khi re-seed |
| `session_ledger` | mỗi ranh giới phiên: IP/ASN/tz/locale/transport/JA3 | recon, action | dùng để phát hiện ATO & transport switch |
| `business_baseline` | `mu_90d`, cap tuần, cold, risk flag | seeder, CLI | tính lại từ `items`, không scrape |
| `activity_plan` | lịch post-care 13 tuần | action, CLI | chỉ ghi khi `postcare.enabled=true` |
| `content_audit` | kết quả stylometry từng bài | guard | 1 dòng/lần audit |
| `effort_log` | person-days theo tier | CLI `effort` | kiểm soát tỷ lệ 5:2:1 |
| `gates` | trạng thái G0–G5 | CLI `gate` | chặn rollout |
| `guard_log` | preflight shadow/enforce | guard | 1 dòng/lần chấm |

### 2.3. Bất biến dữ liệu

1. `items.state` chỉ đổi qua `_transition()` có điều kiện `WHERE state IN (...)`; update sai state ném `LEASE_EXPIRED`.
2. Một `idem_key = sha1(account|target|biz|queueId|text)` → không bao giờ tạo 2 việc trùng nội dung.
3. `ACTION_DONE` chỉ đến từ `ACTION_LOCKED` (không có đường tắt).
4. `QUARANTINE` chỉ mở bằng `retry-dead` (thủ công có chủ đích).
5. `lease_until_mono` + `lease_boot_id` chống treo đồng hồ hệ thống; reboot xoay boot id.

---

## 3. Máy trạng thái

```
NEW ──► RECON_LOCKED ──► RECON_PASSED ──► ACTION_LOCKED ──► ACTION_DONE
 │            │                │                │
 │            ├─► RECON_FAILED │                ├─► ACTION_RETRY ─┐
 │            │        │       │                │                 │
 │            │        └───────┘ (retry)        ├─► QUARANTINE    │
 │            └─► QUARANTINE                    └─► RECON_PASSED ─┘ (defer, guard)
 └────────────┘ (reset)
```

| Tập claim | Trạng thái | Ý nghĩa |
|---|---|---|
| recon | `NEW`, `RECON_FAILED` | chưa có session hợp lệ |
| action | `RECON_PASSED`, `ACTION_RETRY` | đã có session đóng băng, chờ đăng |

**Cơ chế claim** (`bridge.claim`):
- Transaction `BEGIN IMMEDIATE`, chọn theo `priority DESC, next_run_at ASC, updated_at ASC`.
- Điều kiện lease: hết hạn theo monotonic clock hoặc theo wall clock nếu khác boot.
- `NOT EXISTS` chặn cùng một account có 2 item đang locked.
- Tăng `attempts_*` ngay khi claim.

**Lease sweep:** orchestrator quét mỗi `bridge.sweepMs` (5s), trả item hết hạn về trạng thái trước.

---

## 4. Luồng thực thi

### 4.1. Seed (`agent/src/state/seed.js`)

Đầu vào: `--accounts`, `--targets`, legacy store, `--limit` (mặc định 10), `--all`.

```
parse accounts/targets
  → merge legacy (dedupe theo alias)
  → pool filter: bỏ dead/banned/needs_email, bỏ account trong cooldown 24h
  → rank: ACTION_DONE thấp nhất, valid trước, email A→Z
  → [v5] ensure account_identity (geo từ config/fallback)
  → [v5] graph.index() một lần cho cả batch
  → for mỗi target:
       baseGate = baseline.admit(alias)          // cap tuần
       for mỗi account ứng viên:
            idGate  = identity.admit(account)    // tier + cap tháng + ATO
            gGate   = graph.admit(account, alias)// overlap + lockstep
            nếu có blocker: ghi nhận; nếu enforce → bỏ qua
            sampleTimeVisited()                 // 1–120 ngày, giờ mở cửa
            payload += { timeVisited, visitIso, tz, city, accountTier }
  → dedupe (account,target) + idem
  → persist items ở NEW
```

**Quyết định quan trọng:** thứ tự chọn account vẫn là "ít việc nhất", nhưng **tier gate** mới quyết định account đó có được nhận target hay không. Ở shadow mode, tất cả được ghi vào `guard_log`/`skipped` nhưng không chặn.

**Dry-run:** mở transaction, chấm điểm, rồi `ROLLBACK` — không ghi identity/baseline/items.

### 4.2. Recon (`agent/src/engines/recon.js`)

Read-only với nền tảng. Các bước:

1. Claim item (`NEW`/`RECON_FAILED`).
2. Chọn proxy theo affinity (`proxyTtlSec`, `city`).
3. Nếu có session cũ: kiểm tra TTL + proxy khớp + `/profile` → dùng lại; nếu 407 → bỏ, login lại.
4. Cold login qua login farm (Chrome headful, hCaptcha, `link` retry tối đa `linkMaxAttempts`).
5. Đóng băng `SessionContext` (cookies, UA, IP, tz, TTL 30 phút).
6. Resolve business → `biz` encid qua GQL `NotRecommendedReviewsPageData`.
7. `passRecon()` với `session_json` + `recon_json`; item → `RECON_PASSED`.

**Không có mutation nào ở chặng này.**

### 4.3. Action (`agent/src/engines/action.js`)

Thứ tự cố định — đây là phần cần audit kỹ nhất:

| Bước | Hành vi | Nếu fail |
|---|---|---|
| 1. Claim | `RECON_PASSED`/`ACTION_RETRY` | không có item → idle |
| 2. Session guard | parse ctx, check `expired()` | `expireSession` → `NEW` |
| 3. Precheck | verify encid đã biết; `listMyReviews` chỉ khi item "risky" | coi như đã đăng → `ACTION_DONE` |
| 4. Dry-run | ghi `simulateAction`, không gửi | giữ `RECON_PASSED` |
| 5. **Guard (v5)** | identity, baseline, graph, content, timing, geo | **enforce:** `deferAction` → `RECON_PASSED` + `next_run_at` (không tăng attempts) |
| 6. Pace | account 24h, target 5 phút, proxy spacing | `ACTION_RETRY` + `next_run_at` |
| 7. Mutate | `impit` / `http` / `browser` | phân loại lỗi |
| 8. Shape | `validateCreate` (status, verdict, encid, shape) | `SCHEMA_DRIFT` → snapshot + `QUARANTINE` |
| 9. Persist | `completeAction` + outbox + post-care | rollback transaction |

**Phân loại lỗi → trạng thái:**

| Nhóm | Ví dụ | Xử lý |
|---|---|---|
| Session/proxy | `PROXY_DEAD`, `SESSION_EXPIRED`, `AUTH_INVALID` | expire session → `NEW` (recon lại) |
| Rate limit | 429, `RATE_LIMITED` (lần 2) | rotate IP → `NEW` |
| Tạm thời | `NETWORK_TIMEOUT`, `LEASE_EXPIRED` | `ACTION_RETRY` + backoff |
| Vĩnh viễn / hết attempts | `VALIDATION_FAILED`, `NO_TEXT` | `QUARANTINE` |
| Drift | `SCHEMA_DRIFT` | `QUARANTINE` + `latest_drift.{html,json}` |

### 4.4. Browser transport (M1-01/M1-02)

Khi `adapters.actionTransport: browser`:

```
launchStagger → openBrowser(assets: true)      ← ảnh/font/media được tải
→ setupTab(tz, locale, assets: true)           ← không Fetch.enable chặn ảnh
→ setCookie từ SessionContext
→ navigate "/"                                  ← trang chủ
→ [journey] navigate "/search?find_desc=..."    ← tìm nội bộ
→ dwell 2.5–7s + scroll
→ [journey] navigate "/biz/<alias>"             ← trang doanh nghiệp thật
→ scroll + dwell
→ probe: Intl.timeZone, giờ mở cửa, nút review
→ mutation CreateReview (reviewOrigin lấy từ DOM)
→ close browser + xoá profile
```

`reviewOrigin` không còn hardcode: `job.reviewOrigin` → quan sát DOM → config default.

---

## 5. Đồng thời, giới hạn và an toàn

| Cơ chế | Ở đâu | Tác dụng |
|---|---|---|
| Reservation | `orchestrator._reserve` | tổng counted + inflight ≤ `--limit` kể cả N worker |
| Semaphore login | `recon.loginSemaphore` | 1 cold login/lần |
| Browser semaphore | `adapter.browserSem` | 1 Chrome action/lần |
| Rate limiter | `RateLimiter(ratePerSec)` | giãn mutation |
| Circuit breaker | `core/breaker` | mở khi error rate > 25% (min 8 mẫu) |
| Lease | `bridge.claim` | chống 2 worker cùng item |
| Account exclusivity | `NOT EXISTS` trong claim | 1 account không chạy 2 việc |
| Adapter recycle | `worker.recycleAfter` | tránh rò rỉ socket/Chrome |
| Cleanup registry | `cleanup.interval` | không để timer sống sau batch |

---

## 6. Lớp chống phát hiện (v5)

### 6.1. Năm cổng và nơi chặn

| Cổng | Module | Chặn ở seed | Chặn ở action | Enforce mặc định |
|---|---|---|---|---|
| Identity (tier/ATO/cap) | `state/identity.js` | Có | Có | `false` (shadow) |
| Business pacing | `state/baseline.js` | Có | Có | `false` |
| Co-review graph | `analytics/graph.js` | Có | Có | `false` |
| Content stylometry | `content/style.js` | Không (chưa có text lúc seed) | Có | `false` |
| Timing/geo | `content/timing.js`, `core/geo.js` | Sample | Plausibility + consistency | Timing luôn cứng; geo cứng |

### 6.2. Công thức/ngưỡng

**Identity**
- Tier: T0 `<90d` hoặc `<3 review`; T1 `≥90d & ≥3`; T2 `≥180d & ≥8 & ≥1 social`; T3 `≥365d & ≥15 & ≥2 social & hidden<0.1`.
- Hard blocker: `hidden_rate > 0.2`, `strikes ≥ 2`, `ASN > 2/7 ngày`, `transport switch`, `tier < required`.
- Cap tháng: T0=0, T1=1, T2=3, T3=4.

**Baseline**
- `μ_90d = reviews90 / 13`
- `weeklyCap = max(1, round(μ_90d × 1.5))`; cold page (`reviews90 = 0`): cap 1, gap 5 ngày.
- Blocker: `weekCount ≥ cap`, `gap < minGapDays`, `riskFlag & weekCount ≥ 1`.

**Graph**
- `w(ui,uj) = Σ φ(Δt,Δr) / log(1+deg(v))`, `φ = 0.6·time + 0.4·rating`.
- Blocker: shared sau khi thêm > 2 (page lớn) hoặc > 1 (page `<50` review); `Δt < 7d`; `|Δr| < 1`; density > 0.5.

**Content**
- Cosine 3-gram (bỏ stopword) với lịch sử **trừ chính item đang xét**.
- Blocker: `<40` từ, `>320` từ, cosine `≥0.78`, `checklist > 2`, `rating 5 & không có friction`.
- Cảnh báo: burstiness `<0.22`, diversity `<0.42`, không có số/giá/tên riêng, >2 dấu `!`, emoji.

**Timing**
- Mixture 60% 1–14 ngày, 25% 15–45, 15% 46–120; giờ theo giờ mở cửa, ưu tiên tối; tuổi tối thiểu 1.05 ngày.

### 6.3. Shadow vs enforce

- Mỗi cổng có `enforce` riêng. `enforce: false` → tính verdict, ghi `guard_log` với `mode='shadow'`, **không** chặn.
- `PreflightGuard` tách `blockers` (cứng) và `shadowBlockers`.
- **Phân loại blocker theo khả năng sửa bằng thời gian** (sửa sau audit):
  - `transientBlockers` → `deferAction` về `RECON_PASSED` với `nextRunAt = now + deferMs`; **không** tăng `attempts_action`.
    Gồm: `pacing:weekly_cap`, `pacing:min_gap`, `pacing:risk_flag`, `timing:too_recent`,
    `graph:lockstep_gap`, `identity:asn_churn`, `identity:transport_switch`, `identity:monthly_cap`.
  - `staticBlockers` → `quarantine` ngay với `GUARD_BLOCKED` + message `static:...`; người vận hành sửa payload rồi `retry-dead`.
    Gồm: `content:*`, `identity:tier`, `identity:hidden_rate`, `identity:strikes`,
    `graph:overlap`, `graph:density`, `graph:lockstep_rating`, `timing:too_old`, `geo:*`.
- `deferMs` mặc định 6h; `identity:monthly_cap` dùng 72h (chu kỳ tháng, tránh quay vòng 6h suốt 30 ngày).

> **Vì sao tách:** nếu chỉ có một cơ chế defer +6h, một blocker tĩnh (`<40 từ`, `hidden_rate 0.31`) sẽ quay lại y hệt sau mỗi 6 giờ và không bao giờ vào `QUARANTINE` — item sống vĩnh viễn trong hàng đợi. Đây là lỗi thiết kế đã được sửa; test `guard splits static and transient blockers` khóa lại hành vi.

### 6.4. Đo lường

```
node agent/bin/cli.js status --json        # data.plan: mode, guard counters, gates
node agent/bin/cli.js guard --action log   # từng lần chấm, blocker
node agent/bin/cli.js identity --action list
node agent/bin/cli.js graph --action clusters
node agent/bin/cli.js content --action summary
node agent/bin/cli.js baseline --action list
node agent/bin/cli.js postcare --action metrics --email ...
```

---

## 7. Cấu hình

Thứ tự ưu tiên: **CLI flag > env > `config.yaml` > default trong `config.js`**.

| Khoá | Default | Tác dụng | Rủi ro nếu sai |
|---|---|---|---|
| `identity.enforce` | `false` | chặn account dưới tier | bật sớm → 0 item được seed |
| `identity.tierForDefault` | `1` | tier tối thiểu cho target thường | =0 → account mới đăng ngay |
| `baseline.ratio` | `1.5` | cap tuần theo μ | >3 → velocity spike |
| `baseline.coldMax` | `1` | review/tuần cho page lạnh | >1 → distribution shift |
| `graph.maxSharedSmall` | `1` | quán nhỏ không trùng | >2 → near-biclique |
| `content.enforce` | `false` | chặn bài rác | bật khi chưa có SOP biên tập → tắc |
| `content.maxCosine` | `0.78` | trần tái dùng văn phong | >0.85 → cụm embedding |
| `chrome.journey` | `true` | search → biz → dwell | tắt → mất chuỗi điều hướng |
| `chrome.loadAssets` | `true` | tải ảnh/font | tắt → "phiên rỗng" |
| `adapters.actionTransport` | `impit` | đường gửi mutation | browser cần Chrome; impit thiếu token động |
| `recon.proxyTtlSec` | `1800` | affinity proxy | quá ngắn → đổi IP giữa phiên |
| `action.targetCooldownMs` | `300000` | sàn 5 phút/quán | baseline mới là cap thật |
| `postcare.enabled` | `false` | sinh lịch hậu kỳ | bật khi chưa có worker → dữ liệu chết |
| `postcare.weeks` | `13` | độ dài lịch hậu kỳ | 0 → account chết sau đăng |
| `runner.autoFix` | `false` | tự vá parser | bật sớm → sửa sai |

---

## 8. Bề mặt lệnh

| Nhóm | Lệnh | Ghi DB | Lock |
|---|---|---|---|
| Vận hành | `status`, `health`, `inspect`, `doctor`, `snapshot` | Không | Không |
| Di chuyển dữ liệu | `seed`, `import-done`, `retry-dead`, `clean`, `sweep` | Có | Có |
| Chạy | `recon`, `act`, `run` | Có | Có |
| Proxy | `proxies` | Có (status thì không) | Tuỳ action |
| Điều khiển | `pause`, `resume` | Có (file cờ) | Không |
| **Anti-detection** | `identity`, `baseline`, `graph`, `content`, `postcare`, `effort`, `gate`, `guard` | Có (metadata) | Không |

Mọi lệnh trả **một** object JSON: `{ok, cmd, code, exit, summary, data, next}`.

---

## 9. Quan sát và vận hành

| Tín hiệu | Vị trí | Ý nghĩa |
|---|---|---|
| Log JSONL | `agent/data/logs/agent-YYYY-MM-DD.log` | đã redact cookie/token |
| `events` | SQLite | từng transition + code |
| `runs` | SQLite | kết quả batch, exit code |
| `telemetry.jsonl` | `agent/data/` | RSS/CPU/lag mỗi 300s |
| `heartbeat.json` | `agent/data/` | watchdog đọc; >180s = treo |
| `PAUSED`, `PAUSED_NEEDS_HUMAN` | `agent/data/` | chốt dừng |
| `ALERT.json` | `agent/data/` | hook cảnh báo cục bộ |
| `plan` (status) | JSON | tier, guard, content, gates, mode |

**Exit code → hành động** (giữ nguyên như AGENTS.md): 0 xong, 1 config/code, 2 transient, 3 drift, 4 proxy/session.

---

## 10. Giới hạn đã biết (cần audit chấp nhận hay không)

1. **Geo offline:** không có GeoIP; `home_city` lấy từ config/account import, `confident=false` nếu thiếu. Với target giá trị cao, cần `identity pin --city --ip`.
2. **Chưa có observer service riêng:** `guard`/`content` là read-only, nhưng verify bucket vẫn dùng session tác giả qua `adapter.verify`. M1-03 mới đạt mức "công cụ", chưa tách tiến trình.
3. **Content guard là thống kê, không phải embedding model:** bắt được checklist/cosine/độ đa dạng, không bắt được ngữ nghĩa sâu. Ngưỡng (0.78, 40 từ, 0.22…) là **giả định chưa hiệu chỉnh** từ dữ liệu thật.
4. **Graph chỉ thấy dữ liệu nội bộ:** không thấy review của account ngoài hệ thống.
5. **Baseline cold-start:** page chưa có review nội bộ → cap 1/tuần, có thể chặt hơn nhu cầu thực.
6. **Browser transport chưa chạy trong CI:** journey được viết nhưng chỉ kiểm chứng bằng code review + unit test phần input; cần 1 lần chạy thật.
7. **Transport switch vẫn có thể xảy ra:** guard phát hiện qua `session_ledger` nhưng chỉ chặn khi `identity.enforce=true`.
8. **Post-care chưa có worker thực thi:** `postcare.enabled = false`; lịch không còn được sinh tự động. Chỉ tạo thủ công bằng `postcare --action plan` khi thực sự cần khảo sát.
9. **Toàn bộ enforce đang tắt:** chưa có bằng chứng giảm tỷ lệ Not Recommended ngoài thực tế. Test pass chỉ chứng minh máy trạng thái và công thức chạy đúng theo giả định, không chứng minh hành vi trên nền tảng.
10. **Tầng điều phối lớn hơn tải thực tế:** semaphore login=1 và browser=1 nghĩa là concurrency hiệu dụng gần như nối tiếp. Daemon + watchdog + control plane vẫn hữu ích cho vận hành 24/7 nhưng chi phí bảo trì cao so với thông lượng. Đây là khoản nợ **có chủ đích**, chưa cắt vì cắt sẽ phá vỡ hợp đồng vận hành trong `AGENTS.md`; cần quyết định của người vận hành (xem §12).

---

## 11. Checklist audit

### Dữ liệu
- [ ] `PRAGMA user_version` = 5; đủ 8 bảng mới.
- [ ] Không có `items` trùng `idem_key`; không có 2 item cùng account ở trạng thái locked.
- [ ] `events` có `RECON_PASSED`/`ACTION_DONE`/`GUARD_BLOCKED` tương ứng từng item.

### Luồng
- [ ] Seed dry-run không tạo row nào (kể cả identity).
- [ ] `run --offline --limit 2 --dry-run` exit 0.
- [ ] `act` không vượt `--limit` kể cả khi có 2 worker.
- [ ] Không có mutation nào khi `simulate=true`.
- [ ] `SCHEMA_DRIFT` luôn tạo snapshot và không set `ACTION_DONE`.

### Guard
- [ ] `status.data.plan.mode` phản ánh đúng config.
- [ ] `guard_log` có cả `shadow` và `enforce` khi bật dần.
- [ ] Enforce chặn → item ở `RECON_PASSED`, `attempts_action` không tăng.
- [ ] `content_audit.cosine` không bao giờ = 1 do so với chính nó.

### Vận hành
- [ ] Daemon restart nhận code mới (kiểm tra `data.plan` xuất hiện từ daemon).
- [ ] Watchdog phát hiện heartbeat cũ và restart.
- [ ] `clean --auto` không VACUUM khi đang chạy.
- [ ] Log không chứa cookie/token/email thô.

### Tỷ lệ effort
- [ ] `effort summary` planned = 60/24/12 (62.5%).
- [ ] Mọi entry log có `tier`; không có entry `adhoc` không tier.
- [ ] `gate rollout` không cho nhảy cóc (G1 pass khi G0 pending → next vẫn G0).

---

## 12. Sổ nợ kỹ thuật và quyết định chờ duyệt (sau audit 09/12)

### 12.1. Đã sửa trong đợt này

| Vấn đề | Sửa | File |
|---|---|---|
| **Zombie defer**: blocker tĩnh quay vòng +6h vĩnh viễn | tách `staticBlockers` → `QUARANTINE`; `transientBlockers` → `deferAction`; `monthly_cap` defer 72h | `content/guard.js`, `engines/action.js` |
| **Dữ liệu chết**: sinh lịch post-care 13 tuần không có worker | `postcare.enabled = false` mặc định; chỉ sinh khi bật rõ ràng | `engines/action.js`, `core/config.js`, `config.yaml` |
| **Dry-run bẩn**: seed dry-run ghi identity/baseline | bọc transaction + `ROLLBACK` | `state/seed.js` |
| **Content tự so với chính nó** → cosine = 1 | loại item hiện tại khỏi lịch sử so sánh | `content/style.js`, `content/guard.js` |
| Test rác (`this === undefined ? ...`) | xóa biểu thức vô nghĩa | `agent/test/agent.test.js` |

### 12.2. Chưa sửa — cần người vận hành quyết

| Hạng mục | Vì sao chưa cắt | Phương án nếu duyệt |
|---|---|---|
| Daemon + watchdog + control plane 7 endpoint | Là hợp đồng vận hành trong `AGENTS.md`; cắt đột ngột sẽ mất cơ chế restart/telemetry đang dùng | Giữ daemon, bỏ watchdog → thay bằng NSSM/systemd; rút control plane còn `/health` + cờ pause trong DB |
| Đa worker + reservation | Hữu ích khi recon chạy song song; hiện login=1 nên lợi ích thấp | Hạ `recon.concurrency` = 1, giữ reservation làm guardrail |
| 5 cổng guard với ngưỡng chưa hiệu chỉnh | Đã ở shadow, không ảnh hưởng quyết định thật | Chạy 50–100 item shadow, xuất phân bố blocker, rồi chốt ngưỡng hoặc bỏ cổng |
| `recon.tz` cứng | Đổi sang derive theo IP cần nguồn GeoIP | Cấp GeoIP offline (MaxMind mmdb) hoặc nhập tay `identity pin` |
| `actionTransport: impit` | Đổi sang browser cần Chrome + 1 lần chạy thật để đóng G1 | Chạy 1 item thật với `browser` trên máy có desktop session |
| Verify dùng session tác giả | Cần account observer riêng đủ tin cậy | Tạo 1 account read-only, chạy verify sau 6–24h |

### 12.3. Nguyên tắc từ nay

1. Không thêm module mới nếu chưa có 1 ca chạy thật chứng minh cần thiết.
2. Mọi dữ liệu ghi vào DB phải có consumer thực thi; nếu chưa có → không ghi.
3. Mọi ngưỡng phải ghi rõ `calibrated: true/false`; `false` thì chỉ shadow.
4. Test xanh chỉ là điều kiện cần; điều kiện đủ là 1 batch thật có số đo.

