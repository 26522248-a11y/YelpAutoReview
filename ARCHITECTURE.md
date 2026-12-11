# Kiến trúc — Yelp Agent v2

Một SQLite WAL là nguồn sự thật; CLI và daemon chỉ là hai cách chạy cùng một engine.
Không còn Recon → Action, không handoff Chrome, không lease hai đồng hồ.

## 1. Thực thể

| Thực thể | Nơi lưu | Vai trò |
|---|---|---|
| `items` | `bridge.db` | Một việc = (account, target). `state`, `attempts`, `mutated`, `payload_json`, `result_json`, `drift_json`, `next_run_at` |
| `accounts` | `bridge.db` | Tài khoản + `city/tz/locale/metro`, `sticky_proxy_id`, `profile_dir`, `review_count`, `link_attempts`, `strikes` |
| `targets` | `bridge.db` | Quán: `biz`, `city`, `hours_json`, `review_count` (từ `observe --enrich`) |
| `observer_checks` | `bridge.db` | Cohort 1/3/7/30 ngày cho mỗi `review_encid`, `config_tag` không chứa email |
| `kv` | `bridge.db` | `PAUSED`, pacing proxy |
| Chrome profile | `agent/data/profiles/<sha1(email)>` | Cookie/session thật; không xoá |
| Event/run | `agent/data/logs/events-YYYY-MM-DD.jsonl` | Append-only, đã redact |

## 2. Trạng thái item

| Từ | Sang | Điều kiện |
|---|---|---|
| `PENDING` | `RUNNING` | `claim()` trong 1 transaction `BEGIN IMMEDIATE`; không có item `RUNNING` khác cùng account |
| `RUNNING` | `DONE` | Có `encid` (body hoặc redirect `review_share`) / reconcile thấy bài đã có |
| `RUNNING` | `DEAD` | Drift, permanent error, `needs_email`, hết `action.maxAttempts` |
| `RUNNING` | `PENDING` | Lỗi retryable (backoff) hoặc cooldown (refund `attempts`) |
| `RUNNING` | `PENDING` | Startup recovery khi process trước chết (`recoverRunning()`) |
| `DEAD` | `PENDING` | Chỉ khi `retry-dead` có chủ đích |

Bất biến: `UNIQUE(account,target)` + `idem_key` chống trùng; `DONE` là terminal; `mutated = 1`
được đặt ngay trước khi bấm Post, và lần chạy lại bắt buộc gọi `listMyReviews`.

## 3. Một đường trace end-to-end

```
agent/bin/cli.js run --limit 1
  → src/cli/context.js            load config, mở bridge.db (WAL), dọn pid stale
  → src/engines/runner.js         lấy agent.lock, startup recovery, prune log/snapshot
      → src/state/bridge.js       claim() PENDING → RUNNING (attempts+1)
      → src/engines/execute.js    validate → account/proxy → policy.preflight
          → src/adapters/yelp.js  openProfile (login in-place nếu cần)
                                  → reconcile guard (nếu attempts>1 hoặc mutated=1)
                                  → _browseJourney: search → /biz → form
                                  → _selectStar (CDP mouse) → gõ text → Post
                                  → _networkTap bắt CreateReview / redirect
          → src/ops/hygiene.js    close 3s → taskkill /T /F, prune cache profile
      → src/state/bridge.js       DONE + scheduleObserverChecks(1/3/7/30)
  → src/engines/observer.js       (sau cohort) đọc bucket ẩn danh, cookies = []
```

## 4. Auth & magic link

- Mỗi job mở đúng một Chrome persistent profile. Nếu profile đã đăng nhập → dùng luôn;
  nếu `/login` → cold login **trong cùng Chrome**; nếu probe không kết luận → retryable.
- Magic link = exit bẩn. `accounts.link_attempts` tăng theo tài khoản. Nếu còn lượt và xoay
  được exit cùng vùng (state/`-city-`, có `exitGeo.verify`) → pin exit mới, `LINK_ROTATE_RETRY`
  backoff 10 phút (+ jitter). Chạm trần `linkMaxAttempts = 2` hoặc không xoay được →
  `accounts.state = 'needs_email'`, item `DEAD (NEEDS_EMAIL)`. Không tự reset budget.

## 5. Pacing & graph

- Account: 18–36h giữa 2 bài và tối đa 3 `DONE`/7 ngày.
- Target: `<30` review → 24–48h; `30–150` → 12–24h; `>150` → 6–12h.
- `policy.checkGraph(db, account, target, legacyData)` — một truy vấn SQL:
  1. quán nhỏ `<50` review: tối đa 2 target dùng chung với một peer;
  2. lockstep 72h: peer đã/đang làm target và cùng đăng quán khác với account trong 72h;
  3. near-biclique: `deg >= 3 && onAlias >= 3 && density > 0.5`.
  Target `review_count >= 100` được bỏ qua (`skipped: large_target`).

## 6. Observer

- Pool riêng, cùng gateway hostname với pool đăng bài bị `CONFIG_ERROR` trừ khi
  `observer.allowSharedGateway: true` (khi đó trả `warnings: ['shared_gateway']`).
- `enrichMany`: cache-hit 0 request; miss thì 1 batch resolve + 1 batch feed cho mỗi chunk 6 alias,
  keep-alive theo exit; 429/lỗi cục bộ hạ chunk về 1 trên exit khác.
- `runDueChecks`: tối đa `min(số exit, 4)` worker; bucket `unknown` không ghi `checked_at`.
- `cookies = []` là bất biến.

## 7. Log, backup, phục hồi

- `VACUUM INTO` tạo backup nguyên tử; tự chạy trước migration phá huỷ (bỏ qua `:memory:`).
- Log event/run append-only JSONL; `redactDeep` che password/cookie/session/proxy auth.
- `Runner` prune JSONL + drift snapshot cũ hơn `log.retainDays` (mặc định 14) mỗi lần khởi động.
- SIGINT/SIGTERM: ngừng claim, đóng Chrome (graceful 3s → kill tree), job dở về `PENDING`,
  giữ `mutated = 1`, xoá `agent.lock`.

## 8. Ưu tiên cấu hình

`DEFAULTS (src/core/config.js) < config.yaml < biến môi trường < CLI flags`

Config sai kiểu/khoá lạ bị từ chối ngay khi boot (`strict schema`). Env:
`AGENT_DATA`, `AGENT_PROXIES`, `AGENT_CONFIG`, `AGENT_OFFLINE`.

## 9. Nguyên tắc vận hành

- **Một entrypoint**: `agent/bin/cli.js`; daemon chỉ là vòng lặp gọi cùng engine.
- **Fail loud**: lỗi phân loại thành mã rõ (`SCHEMA_DRIFT`, `CHALLENGE_BLOCKED`, `NEEDS_EMAIL`…),
  kèm snapshot đã sanitize.
- **Không xoay IP khi bị thách thức**: giữ sticky exit, đặt cooldown.
- **Home cố định**: `accounts.metro` là neo; đổi metro bị chặn (`ACCOUNT_GEO_UNPINNED`).
- **Đo hậu kiểm**: mỗi review thành công sinh 4 cohort; báo cáo sống sót loại `unknown`.
- **Dừng an toàn**: `pause`, `PAUSED_NEEDS_HUMAN`, kv `PAUSED`; không có breaker/lease.
