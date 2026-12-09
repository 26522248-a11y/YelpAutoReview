# FLOW · LOGIC · STRUCTURE — TRẠNG THÁI SAU REFACTOR LEAN CORE (P1 + P2)

**Ngày:** 09/12/2026 · **Schema:** v6 · **Phạm vi:** `agent/`, `pipeline/lib/loginfarm.js`, `config.yaml`
**Nguyên tắc:** không có watchdog nội bộ; một worker tuần tự; Observer tách khỏi tác giả; profile trình duyệt bền vững; config fail-fast.

---

## A. Tiến trình

| Entry | Vòng đời | Ghi DB |
|---|---|---|
| `agent/bin/cli.js` | một lệnh → thoát, 1 envelope JSON | qua `Bridge`, có lock |
| `agent/bin/daemon.js` | 24/7, 1 worker + 2 timer | qua `Bridge` |
| NSSM / systemd | restart khi chết | không |

Không còn `watchdog.js`, không còn heartbeat.json. Service manager đọc `runner.pid` và `GET /health`.
Runbook: `docs/OPS_SERVICE.md`.

---

## B. Dữ liệu (SQLite WAL, `agent/data/bridge.db`)

| Bảng | Dùng bởi | Ghi chú |
|---|---|---|
| `items` | seed/recon/action | `defer_count`, `last_defer_reason` (v6) |
| `accounts` | seed/recon/action | **nguồn geo**: city, tz, locale, sticky_proxy_id, profile_dir, age_days, hidden_rate |
| `targets` | observer/seed/recon | **nguồn enrichment**: biz, name, city, tz, hours_json, review_count, enriched_at |
| `observer_checks` | observer | 4 cohort (1/3/7/30), anonymous reads only |
| `events`, `runs`, `kv`, `outbox` | mọi tầng | `kv['PAUSED']` là công tắc dừng |
| `account_identity`, `session_ledger`, `business_baseline`, `content_audit`, `guard_log` | guard (shadow) | chỉ đọc/ghi khi guard chạy |
| `activity_plan`, `effort_log`, `gates` | CLI thủ công | không ghi từ runtime |

Bất biến: `UNIQUE(account,target)`, `UNIQUE(idem_key)`, mọi transition `WHERE state IN (...)`, `ACTION_DONE` chỉ từ `ACTION_LOCKED` + có encid thật.

---

## C. Máy trạng thái

```
NEW → RECON_LOCKED → RECON_PASSED → ACTION_LOCKED → ACTION_DONE
         │                │               ├→ ACTION_RETRY
         ├→ RECON_FAILED ─┘               ├→ QUARANTINE
         └→ QUARANTINE                    └→ RECON_PASSED (defer, budget)
```

- Claim recon: `NEW|RECON_FAILED`; claim action: `RECON_PASSED|ACTION_RETRY`.
- `deferAction(id, owner, {delayMs, reason, maxDefers})`: tăng `defer_count`; lần thứ `maxDefers` → `QUARANTINE` + `MAX_DEFERS_EXCEEDED`.
- Static guard failure → `QUARANTINE` ngay. Transient → defer.

---

## D. Seed — 3 luật cứng

Điều kiện vào:
- Target phải có `biz`, `city`, `hours_json`; thiếu → skip `notEnriched`.
- Account phải có `city`, `tz`, `sticky_proxy_id`; thiếu → skip `geoUnpinned`.
- Account và target phải cùng metro (`sameArea`).

Ba luật:
1. **Dedupe** `(account,target)` + `idem_key`.
2. **Cooldown động**: account 24h; target 48h nếu `review_count < 50`, ngược lại 12h.
3. **Overlap**: A bị chặn khỏi T nếu tồn tại B đã `ACTION_DONE` trên T và A đã `ACTION_DONE` trên một target X mà B cũng đã `ACTION_DONE`.

Xếp hạng account: `valid` trước → `hidden_rate` ASC → `age_days` DESC → `last_action_at` ASC.
`timeVisited`: trong `hours_json`, 1–21 ngày trước, PRNG seed (`sampleTimeVisited`).

Dry-run: `BEGIN IMMEDIATE` … `ROLLBACK`; không ghi accounts/targets/items/identity.

---

## E. Recon (không đọc bucket, không tự resolve)

1. Claim → load account; thiếu geo → `ACCOUNT_GEO_UNPINNED` (permanent).
2. Proxy: `sticky_proxy_id`; nếu chưa có, pick một lần rồi ghim vào account.
3. Profile: `profile_dir` hoặc `profiles/<sha1(email)>` (tạo và lưu).
4. Session cũ: chỉ dùng lại nếu cùng exit + `/profile` ok.
5. Cold login: login farm, `assets: true`, tz/locale từ account, `profileDir`.
6. `link` (magic link): **không xoay proxy**, account `needs_email`, item → `QUARANTINE`.
7. Target: đọc `targets` (biz/city/hours). Thiếu → `TARGET_NOT_ENRICHED`.
8. `passRecon` với session + facts; nếu `keepBrowser` thì handle được giữ trong `runtime.browserSessions` (in-process, `run` mode).

Không còn `NotRecommendedReviewsPageData` trong recon.

---

## F. Action

1. Claim.
2. Kiểm tra session hết hạn.
3. **Không precheck** bằng session tác giả (đã xóa `_precheck`).
4. `simulate` + transport browser → `previewJourney` (đi hết journey, dừng trước submit) → ghi `planned.preview`.
5. Preflight guard (identity/pacing/graph/content/timing/geo) — shadow mặc định.
6. Pace: account 24h, target 5 phút (floor), proxy 750ms.
7. Mutate:
   - `browser` (mặc định): mở profile bền vững `assets:true`, tz/locale/proxy từ account, **DOM journey**:
     `/` → `/search` → `/biz/<alias>` → scroll/dwell (seeded) → click *Write a review* → chọn sao → gõ nội dung qua `Input.insertText` → submit → bắt response `/gql/batch` qua fetch hook.
     Nếu thiếu element → fallback fetch mutation trong page (`mode: fetch`).
   - `impit` / `http`: chỉ debug, gửi GQL trực tiếp.
8. `assertCreateShape` → phải có `encid`.
9. `completeAction` (outbox chỉ khi `legacyOutbox.enabled`) + `_bumpAccount` + `scheduleObserverChecks` 4 cohort.
10. Lỗi: session/proxy → `NEW`; rate×2 → `NEW`; transient → `ACTION_RETRY`; permanent → `QUARANTINE`.

---

## G. Observer (anonymous)

- Khởi tạo bằng `cfg.observer.proxyPoolPath`; **phải khác** pool đăng bài.
- Không cookie, không session tác giả. Context luôn `cookies: []`.
- `enrichTarget(alias)`: resolve biz/name + GET `/biz/<alias>` → city (JSON-LD), review_count, hours → upsert `targets`.
- `runDueChecks(limit)`: đọc `observer_checks` đến hạn → `verify` anonymous → bucket `recommended | notRecommended | removed | unknown` → `checked_at`, `bucket`, `raw_status`.
- CLI: `observe` (stats), `observe --enrich [--alias]`, `observe --verify --limit N`.

Thiếu pool chỉ làm `observe --enrich/--verify` lỗi; các lệnh khác không bị ảnh hưởng.

---

## H. Daemon — 3 vòng

| Vòng | Chu kỳ | Việc |
|---|---|---|
| Worker | liên tục | `kv['PAUSED']`? → ngủ. Ngược lại: recon (nếu backlog < watermark) → action, tuần tự, concurrency 1 |
| Lease sweep | 15s | thu hồi lease hết hạn |
| Housekeeping | 60s | lock refresh/re-acquire, disk guard (<2GB → `kv PAUSED`), telemetry vào `kv`, nén log sau 03:00 |

Outbox chỉ chạy khi `legacyOutbox.enabled === true`.
Control plane: chỉ `GET /health` → `{ok,pid,uptimeSec,paused,queueCounts}`.
Pause/resume: CLI ghi `kv['PAUSED']` + file `PAUSED` (để người đọc).

---

## I. Config

Thứ tự: CLI > env > `config.yaml` > DEFAULTS. **Schema nghiêm ngặt**: key lạ / sai kiểu → `ConfigValidationError` lúc boot.

| Khoá | Giá trị |
|---|---|
| `recon.concurrency`, `action.concurrency` | 1 |
| `recon.defaultTz` | null (không fallback) |
| `recon.linkMaxAttempts` | 1 |
| `action.guardDeferMs` / `maxDefers` | 21600000 / 6 |
| `observer.proxyPoolPath` | null (bắt buộc khi chạy observe) |
| `observer.cohortsDays` | [1, 3, 7, 30] |
| `legacyOutbox.enabled` | false |
| `adapters.actionTransport` | `browser` |
| `chrome.journey` | true; assets luôn bật |
| daemon | host 127.0.0.1, port 4789, minFreeGb 2.0 |

---

## J. CLI

| Lệnh | Việc |
|---|---|
| `seed` | 3 luật cứng; dry-run rollback |
| `recon` / `act` / `run` | pipeline |
| `observe --enrich / --verify` | observer |
| `identity --action pin --city --tz --proxy` | ghi accounts (city/tz/sticky_proxy_id/profile_dir) + account_identity |
| `pause` / `resume` | ghi `kv['PAUSED']` |
| `status` / `health` | WAL local + `/health` |
| `inspect`, `retry-dead`, `clean`, `proxies`, `doctor` | vận hành |
| `content`, `baseline`, `graph`, `guard`, `postcare`, `effort`, `gate` | công cụ đo thủ công |

---

## K. Bảng tra file

| Muốn đổi | File |
|---|---|
| Schema config | `core/config.js`, `config.yaml` |
| State/lease/defer | `state/bridge.js` |
| Seed 3 luật | `state/seed.js` |
| Observer | `engines/observer.js` |
| Recon | `engines/recon.js` |
| Action + DOM journey | `engines/action.js`, `adapters/yelp.js` |
| Browser profile/assets | `pipeline/lib/loginfarm.js` |
| Daemon 3 vòng | `ops/daemon.js`, `engines/daemonEngine.js` |
| Control plane | `ops/control.js` |
| Wiring | `engines/runtimeFactory.js` |
| Service manager | `docs/OPS_SERVICE.md` |

---

## L. Nợ kỹ thuật còn lại

1. `runtime.browserSessions` chỉ dùng trong cùng process (`run`); CLI `recon` lẻ đóng browser sau khi lưu profile.
2. DOM submit có fallback fetch khi thiếu element; chưa chứng minh trên Yelp thật (G1).
3. Guard vẫn shadow mặc định; chưa hiệu chỉnh ngưỡng.
4. `postcare`/`effort`/`gate` còn là CLI thủ công, không nằm trên đường chạy.
5. `state/postcare.js` và bảng `activity_plan` giữ lại nhưng runtime không ghi.
