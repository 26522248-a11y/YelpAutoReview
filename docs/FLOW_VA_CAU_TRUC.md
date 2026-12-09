# FLOW · LOGIC · STRUCTURE — MÔ TẢ ĐẦY ĐỦ TRẠNG THÁI HIỆN TẠI

**Ngày:** 09/12/2026 · **Schema:** v5 · **Phạm vi:** `agent/`, `pipeline/lib/loginfarm.js`, `config.yaml`
**Mục đích:** mô tả 100% luồng thực thi, quyết định và cấu trúc để audit. Không có phần "định hướng tương lai" trong tài liệu này; mọi thứ dưới đây là code đang tồn tại.

---

# PHẦN A — CẤU TRÚC

## A1. Cây thư mục liên quan

```
agent/
  bin/
    cli.js              entry one-shot; in đúng 1 envelope JSON; process.exitCode
    daemon.js           entry daemon; signal handler; alert khi crash
    watchdog.js         entry watchdog (giám sát ngoài)
    alert.js            hook cảnh báo cục bộ (ALERT.json + beep)
    soak.js             đọc telemetry 24h, PASS/FAIL
  src/
    adapters/
      yelp.js           toàn bộ giao thức Yelp (pool HTTP/2, impit, Chrome, GQL)
      mock.js           adapter offline cho test
    analytics/
      graph.js          đồ thị đồng đánh giá (overlap, biclique, lockstep)
    cli/
      args.js           parser nghiêm ngặt, COMMANDS spec
      commands.js       registry + implementation lệnh vận hành
      planCommands.js   implementation lệnh anti-detection
      context.js        bootstrap: parse → config → log → db → lock → run
      output.js         envelope + human view + suggestNext
    content/
      style.js          stylometry (cosine 3-gram, checklist, friction)
      timing.js         sampler timeVisited + plausibility
      guard.js          preflight tổng hợp, phân loại static/transient
    core/
      config.js         DEFAULTS, merge, validate, derived paths
      errors.js         CODES, EXIT, classifyError, hintFor
      schema.js         validateSession/Recon/Create/Verify
      lock.js           RunLock (wx + stale detection + refresh)
      log.js            JSONL + rotation + lock
      redact.js         mask cookie/token/proxy
      forensics.js      snapshot drift (HTML outline + meta)
      breaker.js        circuit breaker bền qua restart (kv)
      sample.js         RNG seed + entropy + CV
      geo.js            metro table, deriveProfile, consistency, travel
      governance.js     effort ledger + gates + package list
      metrics.js        Latency percentile (500 mẫu)
      util.js           now, monoNow, sleep, jitter, withTimeout, Semaphore,
                        RateLimiter, backoffMs, atomicWrite, ownerId…
      buffer.js, cpu.js, cpu-worker.js, cleanup.js
    engines/
      recon.js          stage 1 (read-only)
      action.js         stage 2 (mutation)
      orchestrator.js   batch một lần (CLI)
      daemonEngine.js   slot pool dài hạn (daemon)
    net/
      pool.js           HTTP/1.1 + HTTP/2 pool, TLS fingerprint
      fingerprint.js    tlsOptions + header order
    ops/
      daemon.js         AgentDaemon: start, timer, control, outbox, state
      control.js        HTTP control plane (token)
      watchdog.js       check heartbeat → kill/restart
      maintenance.js    nén/xoá log
      notify.js         webhook/Telegram + dedupe
      outbox.js         drainer outbox
      posture.js        plan posture (dùng bởi status + daemon)
      chrome.js         reaper Chrome mồ côi, prune profile, launch stagger
      util.js           readJson/writeJson/log
    state/
      bridge.js         SQLite schema + state machine + claim/lease
      seed.js           tạo items
      identity.js       account_identity + tier + ATO
      baseline.js       business_baseline + pacing
      postcare.js       activity_plan (disabled mặc định)
      session.js        SessionContext
      proxies.js        ProxyPool + health
      proxiesApi.js     SocksNode API
      legacy.js         đọc state.db legacy
      legacySync.js     ghi ngược legacy
      importDone.js     import lịch sử ACTION_DONE
pipeline/lib/loginfarm.js   openBrowser/setupTab/loginFarm (Chrome + relay)
autoreview/runner/bw-blocklist.js   blocklist tracker bên thứ ba
config.yaml                 cấu hình duy nhất
agent/data/                 bridge.db, logs, snapshots, heartbeat, lock, flags
```

## A2. Ba entry point

| Entry | Vòng đời | Ai gọi | Output |
|---|---|---|---|
| `bin/cli.js` | một lệnh rồi thoát | người/agent | 1 envelope JSON hoặc text |
| `bin/daemon.js` | sống tới SIGINT/SIGTERM/recycle | service manager hoặc người | log + heartbeat + control |
| `bin/watchdog.js` | sống ngoài daemon | service manager | log; spawn daemon khi treo |

Điểm chung: mọi entry đều `process.exitCode` + `setTimeout(exit, 25ms)` để không treo vì socket còn sót.

---

# PHẦN B — BOOTSTRAP MỘT LỆNH CLI

Thứ tự chính xác trong `cli/context.js: runCli()`:

```
1. parseArgs(argv)
   - COMMANDS[cmd] phải tồn tại; flag lạ = lỗi ngay
   - bool/int/float/choices; --json bật jsonMode
2. loadConfig({configPath, dataDir, proxiesFile, offline})
   - DEFAULTS ← merge(agent section của file) ← CLI/env
   - derived paths: bridge.db, logs, snapshots, cache, tmp, lock,
     PAUSED, PAUSED_NEEDS_HUMAN, heartbeat, pid, telemetry, control.token
   - leaseReconMs = max(cfg, loginMs + 60s)
   - leaseActionMs = max(cfg, max(createMs, browserCreateMs) + 60s)
   - validate() → cfg.errors[]
3. ensureDirs(); ép TMP/TEMP/TMPDIR vào agent/data/tmp
4. createLogger()
5. cfg.errors && cmd !== doctor → CONFIG_ERROR
6. hardTimeoutFor(cmd, flags):
   - lệnh thường: timeouts.commandMs (120s)
   - recon/act/run: base + limit × per-stage
     recon: loginMs + 15s
     act:   createMs|browserCreateMs + 2×precheckMs + 10s
     chặn trên maxCommandMs (2h)
7. new Bridge(); new Forensics(); ProxyPool.fromFile()
8. nếu needsLock(parsed): RunLock.acquire(ttl = hardMs + 120s)
9. ctx = {cfg, log, bridge, forensics, proxies, lock, cleanup, args, signal, hardTimeoutMs}
10. chạy entry.run(ctx) đua với hardTimeout
11. emit 1 envelope; finally release lock, close forensics, close bridge, cleanup
```

**Xử lý lỗi bất ngờ:** `uncaughtException`/`unhandledRejection` → hủy, đóng DB, in envelope lỗi, spawn alert. **SIGINT/SIGTERM:** abort signal; nếu sau 4s chưa xong → in envelope `TIMEOUT` rồi thoát 2.

**Envelope chuẩn:**
```json
{"ok":true,"cmd":"act","code":"OK","exit":0,"at":"...","ms":123,
 "summary":{...},"data":{...},"next":["..."],"log":"path"}
```
`summary` là số liệu ngắn cho agent đọc; `data` là chi tiết; `next` là gợi ý lệnh kế.

**Exit code** (`exitForError`):

| Code | Exit |
|---|---|
| `CONFIG_ERROR`, `USAGE_ERROR`, `LOCKED` | 1 |
| `SCHEMA_DRIFT` | 3 |
| `PROXY_EXHAUSTED`, `PROXY_DEAD`, `SESSION_EXPIRED`, `AUTH_INVALID`, `NEEDS_EMAIL` | 4 |
| `RATE_LIMITED`, `TIMEOUT`, `NETWORK_TIMEOUT`, `CIRCUIT_OPEN` | 2 |
| `GUARD_BLOCKED` (chỉ lưu trên item, không ném ra CLI) | — |

---

# PHẦN C — DỮ LIỆU

## C1. Bảng lõi

### `items` — đơn vị công việc

| Cột | Kiểu | Ý nghĩa |
|---|---|---|
| `id` | TEXT PK | `sha1(account|target)` |
| `account`, `target` | TEXT | email, alias |
| `state` | TEXT | 8 trạng thái |
| `idem_key` | TEXT UNIQUE | `sha1(account|target|biz|queueId|text)` |
| `priority` | INT | 0 thường, 10 VIP |
| `attempts_recon/action` | INT | tăng khi claim |
| `lease_owner/until/until_mono/boot_id` | | lease 2 đồng hồ |
| `next_run_at` | INT | lịch chạy |
| `payload_json` | TEXT | alias, rating, text, timeVisited, tz, city, tier |
| `session_json` | TEXT | SessionContext đóng băng |
| `recon_json` | TEXT | facts sau recon (biz, profile, accountClass) |
| `result_json` | TEXT | verdict, encid, shape |
| `drift_json` | TEXT | snapshot drift |
| `error_code/msg` | TEXT | lỗi cuối |
| `created_at/updated_at` | INT | ms |

### `accounts`
`email` PK, `pass`, `state` (`new/valid/needs_email/dead`), `class`, `session_json`, `cookie_at`, `last_login_at`, `last_ip`, `review_count`, `last_review_at`, `last_action_at`, `updated_at`.

### `targets`
`alias` PK, `biz` (encid), `name`, `city`, `tz`, `last_action_at`, `updated_at`.

### `events`, `runs`, `kv`, `outbox`
Audit trail; kết quả batch; breaker/state; đồng bộ legacy.

## C2. Bảng v5

| Bảng | Cột chính | Consumer |
|---|---|---|
| `account_identity` | tier, age_days, home_city/tz/locale/lat/lon, home_ip/asn, device_id, verified_*, hidden_rate, reviews_total, rating_entropy, social_edges, strikes, asn_history | seed, guard, CLI |
| `session_ledger` | ts, email, ip, asn, tz, locale, transport, ja3, city | identity.anomalies |
| `business_baseline` | mu_90d, reviews_90d/total, last_review_at, risk_flag, funnel_proxy, cold | baseline.admit |
| `activity_plan` | email, day, hour, action, status | postcare (tắt mặc định) |
| `content_audit` | item, account, target, verdict, score, cosine, reasons | content CLI |
| `effort_log` | day, package_id, tier, pd, owner | effort CLI |
| `gates` | name, status, at, note | gate CLI |
| `guard_log` | item, account, target, stage, mode, ok, blockers, warnings | guard CLI, posture |

## C3. Bất biến
1. `UNIQUE(account,target)` và `UNIQUE(idem_key)` — không tạo trùng.
2. Mọi transition có `WHERE state IN (...)`; sai state → `LEASE_EXPIRED`.
3. Claim loại trừ account đang có item locked (subquery `NOT EXISTS`).
4. `ACTION_DONE` chỉ từ `ACTION_LOCKED`.
5. `QUARANTINE` chỉ mở bằng `retry-dead`.

---

# PHẦN D — MÁY TRẠNG THÁI

```
NEW ──claim──► RECON_LOCKED ──passRecon──► RECON_PASSED ──claim──► ACTION_LOCKED
                   │                            │                        │
                   ├──failRecon──► RECON_FAILED │                        ├──completeAction──► ACTION_DONE
                   │                  │         │                        │
                   │                  └─claim───┘                        ├──retryAction──► ACTION_RETRY
                   │                                                     │                      │
                   └──failRecon(quarantine)──► QUARANTINE ◄──────────────┘ (permanent/drift)
                                                   │
                                              retry-dead
                                                   ▼
                                                  NEW
```

Chuyển tiếp hợp lệ (nguồn: `bridge.js:TRANSITIONS`):

| Từ | Đến |
|---|---|
| NEW | RECON_LOCKED |
| RECON_LOCKED | RECON_PASSED, RECON_FAILED, QUARANTINE, NEW |
| RECON_FAILED | RECON_LOCKED, QUARANTINE |
| RECON_PASSED | ACTION_LOCKED, NEW, QUARANTINE |
| ACTION_LOCKED | ACTION_DONE, ACTION_RETRY, QUARANTINE, NEW, RECON_PASSED |
| ACTION_RETRY | ACTION_LOCKED, NEW, QUARANTINE |
| ACTION_DONE | RECON_PASSED (re-verify) |
| QUARANTINE | NEW |

**Ai chuyển:**

| Hàm | Người gọi | Hiệu ứng |
|---|---|---|
| `claim(stage)` | engine | state → *_LOCKED, lease, attempts+1 |
| `passRecon` | recon | RECON_PASSED + session + facts |
| `failRecon` | recon | RECON_FAILED (nextRunAt) hoặc QUARANTINE |
| `completeAction` | action | ACTION_DONE + result + outbox |
| `retryAction` | action | ACTION_RETRY + backoff |
| `deferAction` | action guard | RECON_PASSED + nextRunAt (không tăng attempts) |
| `quarantine` | cả hai | QUARANTINE + code |
| `expireSession` | action | NEW + xoá session |
| `sweep` | orchestrator/daemon mỗi 5s | giải phóng lease hết hạn |

---

# PHẦN E — SEED

`seed.js: Seeder.plan(opts)`

## E1. Đầu vào
`--accounts FILE`, `--targets FILE`, legacy (`--no-legacy` để tắt), `--limit` (mặc định 10), `--all`, `--text/--rating` mặc định, `--dry-run`.

## E2. Chuẩn hoá
- Accounts: `email:pass`, state `new`.
- Targets: `alias|need|rating|text`; alias lấy từ URL `/biz/<alias>` nếu có.
- Legacy: `state.db` → accounts, queue, reviews; merge theo alias; text thêm vào pool.

## E3. Lọc pool
Loại: thiếu email/pass, state dead/banned/closed/removed/needs_email, `last_review_at` trong 24h (cả legacy và bridge).

## E4. Xếp hạng
`usage(ACTION_DONE) ASC` → `state=valid` trước → email A→Z.

## E5. v5: identity materialise
Với mỗi account trong pool chưa có row:
```
IdentityStore.ensure(email, { city, ip, reviewsTotal, ageDays, hiddenRate, socialEdges })
  → deriveProfile(city | cfg.recon.tz) → home_city/tz/locale/lat/lon
  → device_id = sha1("device:"+email)[0:16]
```
Insert-only: re-seed không reset dữ liệu tích luỹ.

## E6. Vòng lặp target × account

```
graphIdx = graph.index()                     // một lần/batch
for target q in live:
  baseGate = baseline.admit(q.alias)
  candidates = pool - assigned - đã review
  for i in 0..min(need, texts, candidates):
    idGate  = identity.admit(account, {priority, riskFlag, minTier})
    gGate   = graph.admit(account, alias, {idx: graphIdx})
    reasons = idGate.blockers + baseGate.blockers + gGate.blockers
    nếu reasons:
        ghi byReason; shadowWouldBlock++
        nếu component.enforced && !ok → continue (bỏ qua account)
    visit = sampleTimeVisited({now, seed, hours})
    payload = {alias, name, rating, text, queueId, accountClass,
               ts: visit.ts, timeVisited: visit.ts, visitIso, tz, city, accountTier}
    dedupe (account,target) + idem_key
    items.push(...)
```

**Chế độ:** shadow (mặc định) ghi nhận nhưng không bỏ qua; enforce bỏ qua thật.

**Dry-run:** mở `BEGIN IMMEDIATE` trước vòng lặp, `ROLLBACK` trước khi trả kết quả → không ghi identity/baseline/items.

## E7. Kết quả
`data.guard = {mode, shadowWouldBlock, byReason, identity summary}`, `data.visitPlan = {sampled, weekendPct, avgDaysAgo, hours}`, `data.skipped` gồm `tier/pacing/overlap`.

## E8. Persist
`upsertTarget` cho target chạm; `upsertAccount` cho account có pass; `seedItems(items)`; log `seed_plan`.

---

# PHẦN F — RECON

`recon.js: ReconEngine.tick(owner)`

## F1. Claim
`bridge.claim('recon', owner, filter)` → `NEW|RECON_FAILED`, lease 240s.

## F2. Kiểm tra payload
`alias`, `text` ≥ 10 ký tự (nếu thiếu → `NO_TEXT`).

## F3. Tài khoản
`getAccount`, loại dead/banned/closed/removed (`ACCOUNT_BANNED`), `needs_email` (`NEEDS_EMAIL`), thiếu pass (`CONFIG_ERROR`).

## F4. Session
```
proxy = proxies.pick({ttl: recon.proxyTtlSec, city: recon.city})
  - chọn top 60% theo score (ok×2 − fail×3 − quota×5), xoay vòng
  - nếu proxy không explicit: thêm suffix -sessid-<4B>-sesstime-<ttl>

nếu có session cũ và chưa hết hạn:
    GET /profile (validateSession)
    ok  → dùng lại (reused=true)
    401/403 → log; 407 → xoá session + report proxy dead; lỗi khác → ném

cold login:
    adapter.login({email, pass, proxy, tz: cfg.recon.tz})   // Chrome headful + relay
    qua Semaphore(loginConcurrency=1)
```

**Bảng ánh xạ login → hành động:**

| `row.state` | Hành động | Code |
|---|---|---|
| `ok` + session | lưu account valid, reset link attempts, report proxy ok | — |
| `badpass` `closed` `notfound` | account `dead` | `ACCOUNT_BANNED` |
| `link` | `noteLinkAttempt`; nếu `≥ linkMaxAttempts` → account `needs_email` | `PROXY_DEAD` hoặc `NEEDS_EMAIL` |
| `tokfail` `noise` `block` | không lưu; retry | `NETWORK_TIMEOUT` |
| khác | retry | `AUTH_INVALID` |

## F5. Resolve target
- Cache `targets.biz` → dùng luôn.
- Ngược lại: GQL `NotRecommendedReviewsPageData(businessEncidOrAlias)` → `businessByEncidOrAlias.encid`, lưu `targets`.

## F6. Facts + validate
```
facts = {alias, biz, name, rating, text, queueId, session,
         profile{reviews,photos,friends,avatar,elite},
         accountClass: VIP(nếu elite|reviews≥50) | RISK(reviews≤1 & no avatar) | NORMAL,
         proxyKey, reconAt, reused}
assertRecon(facts)  // schema.js: alias, biz, rating 1..5, text ≥10, session (proxy_url, UA, cookies, TTL, auth cookie)
passRecon(id, {session, facts})
```

## F7. Lỗi
- `SCHEMA_DRIFT` → `forensics.saveDrift` + `markDrift`.
- `PROXY_DEAD` → xoá session, account state `new`.
- `permanent` hoặc `attempts ≥ maxAttempts+2` → `RECON_FAILED` với quarantine.
- Còn lại → `RECON_FAILED` + backoff (800ms → 30s).

---

# PHẦN G — ACTION

`action.js: ActionEngine.tick(owner, {simulate})`

## G1. Thứ tự tuyệt đối

```
1  claim('action')                       RECON_PASSED | ACTION_RETRY
2  parse SessionContext
   thiếu cookie        → VALIDATION_FAILED
   ctx.expired()       → expireSession → NEW
3  _precheck (chỉ khi "risky")
   - result.encid đã biết → adapter.verify([encid])
       recommended → completeAction('already')
   - risky = có result | attempts_action>1 | error_code ∈ {LEASE_EXPIRED,
     NETWORK_TIMEOUT, RATE_LIMITED, SESSION_EXPIRED, PROXY_DEAD}
       → adapter.listMyReviews() → nếu có alias+encid → 'already'
4  simulate? → simulateAction({planned...}) → giữ RECON_PASSED
5  build job {biz, rating, text, ts, tz, city, alias, id, reviewOrigin, timeVisited}
6  guard.run({stage:'action', itemId, account, alias, text, rating,
              visitedAt, target{priority}, session{tz,ip,city}})
   !ok && staticBlockers  → quarantine(GUARD_BLOCKED, "static:...") → QUARANTINE
   !ok && transient       → deferAction(nextRunAt = now + deferMs) → RECON_PASSED
   ok                     → tiếp
7  _pace:
   accountCooldownWait(24h)   → skip
   reserveTarget(5 phút)      → skip
   reserveProxy(750ms±750)    → nếu > proxyMaxWaitMs(5s) skip; nếu không, sleep
8  mutate:
   createMs = transport==='browser' ? browserCreateMs+2s : createMs+1s
   adapter.create(ctx, job)  (withTimeout)
   assertCreateShape(res)     // status, verdict∈{created,already,needs_email,
                              //  create_error,blocked}, encid string|null, shape object
   touchSession(ctx)
9  verdict 'created'|'already'
   thiếu encid → SCHEMA_DRIFT
   completeAction({verdict, encid, reviewId, status, code, shape(+journey)})
   _bumpAccount; _schedulePostCare(nếu enabled); touchAccountAction
   report proxy ok
10 verdict 'needs_email' → QUARANTINE NEEDS_EMAIL
11 verdict blocked/create_error:
   429 → RATE_LIMITED; /RATE.?LIMIT/ → RATE_LIMITED
   403/407 → PROXY_DEAD
   html   → SESSION_EXPIRED
   /NEEDS_EMAIL|UNCONFIRMED|FORBIDDEN/ → QUARANTINE NEEDS_EMAIL
   còn lại → TARGET_CONDITION_NOT_MET
12 catch: classifyError →
   PROXY_DEAD|SESSION_EXPIRED|AUTH_INVALID → expireSession → NEW
   RATE_LIMITED && attempts≥2 → expireSession ('rotate IP') → NEW
   SCHEMA_DRIFT → forensics.saveDrift + markDrift
   drift|permanent|attempts≥maxAttempts → QUARANTINE
   còn lại → ACTION_RETRY + backoff(1.5s→120s)
```

`_pace` dùng `bridge.reserveTarget` / `reserveProxy` ghi `last_action_at` trên `targets`/`kv` để hai worker không cùng chiếm một slot.

## G2. Guard — chi tiết

`content/guard.js: PreflightGuard.run(input)` hợp nhất:

| Thành phần | Nguồn verdict | Prefix |
|---|---|---|
| identity | `identity.admit(account, target)` | `identity:` |
| baseline | `baseline.admit(alias)` | `pacing:` |
| graph | `graph.admit(account, alias, {idx})` | `graph:` |
| content | `content.audit({text, rating, history})` | `content:` |
| timing | `timing.plausible(visitedAt, now)` | `timing:` |
| geo | `core/geo.consistency(identity row, session)` | `geo:` |

Mỗi verdict có `enforced`. Nếu `wouldBlock` và `enforced === false` → vào `shadowBlockers` (không chặn). Nếu `enforced` → vào `blockers`.

Sau đó:
```
staticBlockers   = blockers không khớp TRANSIENT[]
transientBlockers= blockers khớp TRANSIENT[]
deferMs = max(deferMsFor(b) cho transient) hoặc 6h
```

Ghi `guard_log` với `mode = shadow|enforce`, `ok`, danh sách blocker (`~` tiền tố cho shadow).

## G3. Identity — công thức

```
ageDays = age_days ?? floor((now - created_at)/day)
tier:
  T0 mặc định
  T1 nếu age ≥ 90 và reviews ≥ 3
  T2 nếu age ≥ 180 và reviews ≥ 8 và social ≥ 1
  T3 nếu age ≥ 365 và reviews ≥ 15 và social ≥ 2 và (hidden null hoặc < 0.1)
  tier = max(tier_tính_được, tier_lưu)
blockers: hidden_rate > 0.2 | strikes ≥ 2 | asn_churn>2/7d | transport_switch
cap tháng: T0=0, T1=1, T2=3, T3=4
rateOk: cap=0 ? used=0 : used<cap
requiredTier: minTier | riskFlag→3 | priority VIP→2 | default 1
```

## G4. Baseline — công thức

```
μ90 = reviews90 / 13        (reviews90 = items ACTION_DONE trong 90 ngày)
cold = reviews90 = 0 hoặc total < 3
cap  = cold ? 1 : max(1, round(μ90 × ratio))
gap  = cold ? 5 : 3 ngày
blockers: weekCount ≥ cap | gapDays < gap | riskFlag && weekCount ≥ 1
```

## G5. Graph — công thức

```
phi(dt,dr)   = 0.6 · 1/(1+dt/7) + 0.4 · (1 - min(1,|dr|/4))
w(ui,uj)     = Σ_shared phi(dt,dr) / log(1+deg(v))
overlap sau  = số quán chung + (peer đang có mặt ở alias ? 1 : 0)
maxShared    = alias có <50 review ? 1 : 2
blockers: after > maxShared
          dt < 7 ngày khi cùng alias
          |rating - rating_peer| < 1 khi cùng alias
          mật độ peers/deg > 0.5 (deg≥3 và peers≥3)
```

## G6. Content — công thức

```
shingles  = 3-gram của token (bỏ stopword)
cosine    = |A∩B| / sqrt(|A|·|B|)
metrics   = words, sentences, avgSentence, burstiness=stdev/mean,
            diversity=unique/total, checklist (12 regex), friction (10 regex),
            numbers, money, properMid, exclamations, emoji, paragraphs
blockers  = words<40 | words>320 | cosine≥0.78 | checklist>2 | (rating5 & friction=0)
reasons   = burstiness<0.22 | diversity<0.42 | exclamations>2 | no_specifics |
            emoji | single_block
score     = 100 − checklist×8 − friction_missing×18 − … (chặn bởi blocker)
verdict   = block nếu blocker|score<50; revise nếu <70; pass
```

Lịch sử so sánh loại trừ item hiện tại (`excludeId`) để không tự so với chính mình.

## G7. Timing

```
bucket: 60% 1–14 ngày, 25% 15–45, 15% 46–120
ngày: đảm bảo thứ trong tuần quán mở (tối đa 6 lần thử)
giờ: 2 draw trong [open, close), lấy max (thiên về tối), 25% giảm 1 giờ
tuổi tối thiểu 1.05 ngày (nếu rơi vào < 1.05 thì lùi thêm ngày)
plausible: 0.5 ≤ ageDays ≤ 180
```

## G8. Transport

| Transport | Đường đi | Đặc điểm |
|---|---|---|
| `impit` | `_createWithImpit` → GQL qua impit (Chrome TLS) | mặc định; không mở trang quán |
| `http` | `_gql` qua pool HTTP/2 + fingerprint | Node OpenSSL |
| `browser` | `_createInBrowser` | Chrome thật, journey, assets |

**Browser journey:**
```
openBrowser({assets:true})  → relay → proxy
setupTab({tz, locale, assets:true})  → không Fetch.enable ảnh/font
setCookie từng cookie
navigate /            → chờ readyState
navigate /search?find_desc=<alias>&find_loc=<city>
dwell 2.5–7s; scroll 60% viewport
navigate /biz/<alias>
scroll 45%; dwell 2.5–7s
probe JS: Intl.timeZone, giờ mở cửa (regex), nút review, title
payloadInput.reviewOrigin = DOM origin || config default
POST /gql/batch (fetch trong page, credentials include)
_classify(...) → thêm journey{ok,steps,tz,origin,hours,title}
đóng Chrome + xoá profile
```

## G9. Adapter GQL — mã lỗi

| HTTP | Code |
|---|---|
| 403/407 | `PROXY_DEAD` |
| 429 | `RATE_LIMITED` |
| 401 | `SESSION_EXPIRED` |
| ≥500 | `NETWORK_TIMEOUT` |
| HTML login/captcha | `SESSION_EXPIRED` |
| JSON không parse được | `SCHEMA_DRIFT` |

`CreateReview` verdict:
`created` (có encid), `already` (`CANNOT_CREATE_REVIEW_UPDATE|UPDATE`),
`needs_email` (`UNCONFIRMED|FORBIDDEN|NEEDS_EMAIL|require_link|"confirm it's really you"`),
`blocked` (403/429), `create_error`.

---

# PHẦN H — ORCHESTRATOR (CLI batch)

`orchestrator.run(opts)`:

```
limit = all ? ∞ : max(1, opts.limit || 10)
reconBudget = actionBudget = limit
reconConcurrency = min(64, concurrency || 6)
actionConcurrency = min(16, actionConcurrency || 2)
endAt = now + budgetMs
limiter = RateLimiter(rate, burst=1)

timer: sweep 5s | progress 5s | watch 1s

loop(kind):
  stop? endAt? budget? watermark?
  reserve(kind)                       // tổng counted+inflight ≤ budget
  breaker.allow()?                    // không → sleep openForMs
  action: limiter.take()
  engine = new Recon/ActionEngine(...)
  res = engine.tick(owner, {simulate})
  nếu res null → idle poll; nếu nothing ready → stop('no_work')
  counted = recon || simulate || res.mutated
  record counters + breaker + latency; recycle adapter mỗi 40 tick
```

**Dừng:** `budget` (đủ limit), `no_work`, `timeout`, `signal`. Exit code do `decideExit(outcome)`.

---

# PHẦN I — DAEMON

`ops/daemon.js: AgentDaemon.start()`

```
ensureDirs; lock (ttl 24h, owner pid:X)
bridge; forensics; proxies
DaemonEngine{slots từ cfg, adapterFactory, loginSem, limiter}
ghi runner.pid
timers: heartbeat 30s; lock guard 15s
control token = env hoặc random 16B → control.token (chmod 600)
startControl(127.0.0.1:4789)
OutboxWorker (5s)
notify(daemon_started)
chạy song song: engine.run(), outbox.run(), adaptive 10s, diskGuard 60s,
                telemetry 300s, maintenance 60s, recycle 60s
```

## I1. DaemonEngine

```
maxRecon = daemon.maxReconSlots (8)
maxAction = daemon.maxActionSlots (4)
slots.recon  = min(maxRecon, recon.concurrency)   // 6
slots.action = min(maxAction, action.concurrency) // 2
for i in 0..maxRecon: _loop('recon', i)
for i in 0..maxAction: _loop('action', i)
  mỗi loop chỉ chạy khi i < slots[kind] và !paused
  action: limiter.take()
  login: loginSem(1) trong ReconEngine
  browser: browserSem(1) trong adapter
```

Thực tế đồng thời: recon ≤ 6 (nhưng login tuần tự), action ≤ 2 (browser tuần tự 1).

## I2. Control plane (local, token)

| Endpoint | Việc |
|---|---|
| `/health` | pid, uptime, paused, slots, inflight, outbox |
| `/status` | snapshot daemon + engine + bridge.stats() |
| `/metrics` | telemetry + engine + memory + disk |
| `/pause` | engine.pause + ghi PAUSED |
| `/resume` | engine.resume + xoá PAUSED/PAUSED_NEEDS_HUMAN |
| `/stop` | stop('control') |
| `/reload` | load lại config, cập nhật engine.cfg |

Không có endpoint ghi item; mọi thay đổi dữ liệu đi qua engine/CLI.

## I3. Vòng nền

| Vòng | Chu kỳ | Việc |
|---|---|---|
| heartbeat | 30s | `heartbeat.json` {ts, pid, state} |
| lock guard | 15s | mất lock → acquire lại; fail → pause engine |
| adaptive | 10s | lag > 250ms hoặc heap > 600MB → giảm slot; khỏe 60s → tăng |
| disk guard | 60s | free < 2GB → pause + PAUSED_NEEDS_HUMAN; > 2.5GB → resume |
| telemetry | 300s | RSS/heap/lag/db/wal/disk + counters + latency → kv + log + memory |
| maintenance | 60s check | sau 03:00, pause, `cmdClean`, nén log, quick_check fail → pause |
| recycle | 60s check | đúng ngày/giờ, ≥6 ngày từ lần trước → stop + exit 0 |

## I4. Outbox
`review_done` → nếu `legacy.syncReview` thì `syncReview()`; notify. Lỗi → retry backoff 5s→300s; ≥5 lần → alert `OUTBOX_FAILED`. Không rollback `ACTION_DONE`.

---

# PHẦN J — WATCHDOG

`ops/watchdog.js`

```
checkIntervalSec 30
staleAfterSec 180
killGraceSec 10
restartDelay 5 → 600s exponential (flap count)
maxRestartsPerHour 5 → vượt thì suppress 30 phút

checkOnce():
  pid từ runner.pid, đọc heartbeat
  alive && age ≤ stale → healthy; nếu ổn định > stableAfter → reset flap
  còn lại:
     release stale agent.lock
     kill cây tiến trình (ntrễ Chrome)
     xoá pid file
     spawn daemon.js (detached, AGENT_SUPERVISED=1)
```

---

# PHẦN K — CẤU HÌNH

## K1. Thứ tự ưu tiên
`CLI flag > env > config.yaml (mục agent:) > DEFAULTS`.

## K2. Đường dẫn suy ra
| Biến | Giá trị |
|---|---|
| `bridge.file` | `dataDir/bridge.db` |
| `log.dir` | `dataDir/logs` |
| `snapshot.dir` | `dataDir/debug_snapshots` |
| `cacheDir`, `tmpDir` | `dataDir/cache`, `dataDir/tmp` |
| `lockFile` | `dataDir/agent.lock` |
| `pauseFile` / `pausedHumanFile` | `PAUSED` / `PAUSED_NEEDS_HUMAN` |
| `heartbeatFile` | `dataDir/heartbeat.json` |
| `pidFile` | `dataDir/runner.pid` |
| `telemetryFile` | `dataDir/telemetry.jsonl` |
| `controlTokenFile` | `dataDir/control.token` |
| `legacy.dir` | `YAR_DATA` > sibling `YelpAutoReview/data` > `autoreview/data` |

## K3. Giá trị hiệu lực (config.yaml hiện tại)

| Nhóm | Giá trị |
|---|---|
| limits | default 10, reconMax 500, actionMax 500 |
| timeouts | login 180s, create 20s, browserCreate 90s, precheck 10s, idleExit 30s, maxCommand 2h |
| recon | concurrency 6, proxyTtl 1800s, sessionTtl 1800s, tz America/New_York, linkMaxAttempts 5, actionWatermark 4 |
| action | concurrency 2, rate 0.8, maxAttempts 4, targetCooldown 5m, accountCooldown 24h, proxyCooldown 750ms |
| chrome | journey true, loadAssets true, dwell 2.5–7s, cdp 25s |
| identity | enforce false, maxAsnPerWeek 2, hiddenRateMax 0.2, strikesMax 2, tierDefault 1, tierVip 2, tierRisky 3 |
| baseline | enforce false, ratio 1.5, minGap 3d, coldGap 5d, coldMax 1 |
| graph | enforce false, maxShared 2, maxSharedSmall 1, smallDeg 50, minGap 7d, minRatingDelta 1, densityMax 0.5 |
| content | enforce false, maxCosine 0.78, words 40–320, burstiness 0.22, diversity 0.42, checklist 2, minScore 70 |
| postcare | enabled false, weeks 13, blankEvery 8 |
| adapters | impit, fingerprint chrome, reviewOrigin biz-details-war-button |
| daemon | port 4789, maxRecon 8, maxAction 4, adaptive, lag 250ms, heap 600MB, minFree 2GB |
| watchdog | 30s, stale 180s, max 5 restart/h, backoff 5→600s |

---

# PHẦN L — CLI SURFACE

| Lệnh | Lock | Ghi DB | Flags chính |
|---|---|---|---|
| `status` | – | – | – |
| `health` | – | – | – |
| `inspect` | – | – | `--id --state --code --limit --snapshot` |
| `seed` | có (trừ dry-run) | items/accounts/targets/identity | `--accounts --targets --limit --all --dry-run --no-legacy` |
| `recon` | có | items/accounts | `--limit --all --account-id --concurrency --idle-ms --dry-run` |
| `act` | có | items | `--limit --all --rate --dry-run` |
| `run` | có | items | như trên |
| `retry-dead` | có | items | `--id --state --code --limit --dry-run` |
| `clean` | có | events/runs/snapshots/logs | `--auto --vacuum --dry-run` |
| `import-done` | có | items | `--from-stage --all --dry-run` |
| `proxies` | tuỳ action | proxies.txt | `--action status/ensure/fetch` |
| `sweep` | có | items | – |
| `pause` / `resume` | – | file cờ | `--reason` |
| `doctor` | – | – | `--probe` |
| `snapshot` | – | – | `--lines` |
| `identity` | – | account_identity | `--action summary/list/show/pin/import` |
| `baseline` | – | business_baseline | `--action summary/list/refresh/risk/funnel --alias --value` |
| `graph` | – | – | `--action summary/overlap/admit/clusters --account --peer --alias` |
| `content` | – | content_audit | `--action audit/history/summary --text --file --account --rating` |
| `postcare` | – | activity_plan (thủ công) | `--action summary/plan/due/complete/metrics --email` |
| `effort` | – | effort_log | `--action summary/log/packages --package --tier --pd` |
| `gate` | – | gates | `--action list/set/rollout --name --status` |
| `guard` | – | – (đọc guard_log) | `--action summary/log` |

---

# PHẦN M — QUAN SÁT

| Tín hiệu | Nội dung | Ai ghi |
|---|---|---|
| `logs/agent-YYYY-MM-DD.log` | JSONL, đã redact; rotation 5MB × 4 + nén | logger |
| `events` | transition + code + data (redact, ≤2KB) | bridge |
| `runs` | batch: cmd, mode, processed, exit, counters | CLI |
| `telemetry.jsonl` | RSS/heap/lag/counters mỗi 300s | daemon |
| `heartbeat.json` | ts/pid/state, 30s | daemon |
| `PAUSED` / `PAUSED_NEEDS_HUMAN` | cờ dừng | CLI, disk guard |
| `ALERT.json` / `.jsonl` | cảnh báo cục bộ | alert.js |
| `status.data.plan` | tier, guard, content, pacing, postcare, mode, gates | posture.js |
| `debug_snapshots/latest_drift.*` | outline HTML + missing | forensics |

---

# PHẦN N — SỔ NỢ / KHÔNG NHẤT QUÁN (audit phải biết)

| # | Vấn đề | Chi tiết | Ảnh hưởng |
|---|---|---|---|
| 1 | `DaemonEngine` không truyền `postcare` | ActionEngine trong daemon có `postcare=null` | post-care không bao giờ chạy ở daemon (hiện cũng disabled) |
| 2 | `postcare.enabled=false` | chỉ CLI `postcare plan` ghi dữ liệu | không có dead data tự động |
| 3 | Toàn bộ `enforce` = false | guard chỉ ghi log | chưa giảm NR; chỉ đo |
| 4 | `recon.tz` cứng | identity cũng lấy fallback từ đây | mọi account cùng tz nếu chưa pin city |
| 5 | `cfg.recon.city` không có trong DEFAULTS | proxy suffix city chỉ khi truyền config | sticky session không phân vùng |
| 6 | `action.guardDeferMs` không có trong DEFAULTS/yaml | mặc định 6h trong code | khó đổi mà không sửa code |
| 7 | `identity.grade` tham số không dùng | tàn dư | vô hại |
| 8 | `content` guard chỉ chạy khi có `text` | item thiếu text vẫn qua guard | nhưng `NO_TEXT` đã chặn trước |
| 9 | Verify dùng session tác giả | `verify()` gọi trong precheck | M1-03 chưa tách |
| 10 | `browser` journey dùng `Math.random` cho dwell | không replay được | chỉ ảnh hưởng điều tra |
| 11 | `openBrowser` mặc định vẫn chặn ảnh | login farm giữ nguyên; chỉ action set `assets:true` | đúng chủ đích |
| 12 | Daemon đang chạy code cũ | PID 9044, start 12/8 19:22 | guard mới/posture chưa active trong daemon |
| 13 | `planPosture` tính local khi daemon cũ | CLI bù số liệu | số liệu đúng, nguồn khác |
| 14 | Test 109/109 chỉ là unit/state | không chứng minh hành vi nền tảng | cần 1 batch thật |
| 15 | `browser` transport chưa chạy Chrome thật | chỉ unit test input | G1 chưa đóng |
| 16 | Guard thresholds chưa hiệu chỉnh | 0.78/40/0.22… là giả định | cần shadow 50–100 item |

---

# PHẦN O — BẢNG TRA NHANH "CHẠM Ở ĐÂU"

| Muốn đổi | File |
|---|---|
| Hợp đồng dữ liệu recon/create/verify | `core/schema.js` |
| Thêm/bớt trạng thái, lease, claim | `state/bridge.js` |
| Luồng seed, xếp hạng, gate | `state/seed.js` |
| Tier, ATO, cap tháng | `state/identity.js` |
| Cap tuần, cold page | `state/baseline.js` |
| Overlap, biclique | `analytics/graph.js` |
| Stylometry | `content/style.js` |
| timeVisited | `content/timing.js` |
| Static/transient, defer | `content/guard.js` |
| Thứ tự action | `engines/action.js` |
| Login/session | `engines/recon.js` + `adapters/yelp.js` |
| Batch một lần | `engines/orchestrator.js` |
| Slot daemon | `engines/daemonEngine.js` |
| Vòng nền daemon | `ops/daemon.js` |
| Control plane | `ops/control.js` |
| Watchdog | `ops/watchdog.js` |
| Cấu hình | `core/config.js` + `config.yaml` |
| Exit code / mã lỗi | `core/errors.js` |
| CLI | `cli/args.js`, `cli/commands.js`, `cli/planCommands.js` |
