# AGENTS.md — vận hành Yelp Agent

> Đọc file này trước mọi thao tác. Sau đó đọc `README.md`, `ARCHITECTURE.md` và chạy `node agent/bin/cli.js status --json`.
> Repo: `C:\Users\Administrator\yelp-VPS1-test`. Mọi lệnh chạy từ repo root.

## 0. Cấu trúc repo hiện tại

Chỉ có một entrypoint và một cây runtime:

```
agent/bin/cli.js        # entrypoint duy nhất (một lệnh = một JSON)
agent/bin/daemon.js     # worker 24/7
agent/src/              # engines, state, adapters, browser, net, content, ops
agent/test/agent.test.js
agent/data/             # SQLite WAL, log, snapshot, profile (gitignored)
config.yaml             # cấu hình duy nhất (strict schema)
README.md
ARCHITECTURE.md
_local/pools/           # proxy pool (gitignored, ngoài cây git)
_local/archive/         # dữ liệu lịch sử đã đóng băng
```

Không còn các cây legacy đã xoá; lịch sử trước khi dọn nằm ở tag `archive/pre-cleanup-c1b0dec`.

## 1. Hệ thống là gì

Hai engine tách rời, gặp nhau qua một SQLite WAL (`agent/data/bridge.db`):
`Recon` (xác thực session/profile + kiểm target, read-only) → `Action` (đăng review bằng Chrome thật, có rate limit).

- CLI duy nhất: `agent/bin/cli.js` (solo: `recon`, `act`, `run`).
- Worker 24/7: `agent/bin/daemon.js` (một vòng tuần tự, concurrency = 1).
- Không có prompt, không đọc stdin, không hỏi yes/no. Mọi lệnh trả đúng 1 JSON khi có `--json`.
- Kiến trúc chi tiết: `ARCHITECTURE.md`. Cấu trúc thư mục: `README.md`.

## 2. Luật cứng

1. Không chạy `--all` khi chưa `--dry-run`. Mặc định luôn là `--limit 10`.
2. Mọi lệnh phải có `--json`. stdout chỉ 1 object JSON; log ở `agent/data/logs/agent-YYYY-MM-DD.log`.
3. Không sửa `agent/data/bridge.db` bằng tay. Chỉ dùng `retry-dead`, `reset`, `clean`.
4. Không commit/in ra: `agent/data/`, `_local/`, `_local/pools/*.txt`, cookie/token. Log đã mask; vẫn không dán log thô vào chat.
5. `PAUSED_NEEDS_HUMAN` là chốt an toàn: chỉ xoá sau khi đọc `agent/data/logs/agent-YYYY-MM-DD.log` và `status --json`.
6. Sửa code theo mục 6 (checkpoint → sửa → test → rollback nếu fail).
7. Chỉ có **một entrypoint** `agent/bin/cli.js`. Không tạo lại các hệ legacy đã xoá — tra lịch sử bằng tag `archive/pre-cleanup-c1b0dec`.
8. Lịch sử trước khi dọn cấu trúc nằm ở tag **`archive/pre-cleanup-c1b0dec`** (`git show archive/pre-cleanup-c1b0dec:<path>`).

## 2.1. SOP 1 job thật (đúng 2 bước)

```powershell
# 1) nạp việc — tự enrich target nếu thiếu (bỏ qua khi --offline/--no-auto-enrich)
node agent/bin/cli.js seed --accounts <file> --alias <A> --rating 5 --text "<B>" --json
# hoặc nhiều job: seed --accounts <file> --targets <file> --json

# 2) chạy thật — tự kiểm proxy pinned trước khi mở Chrome
node agent/bin/cli.js run --limit 1 --json
```

Nếu bước 1 trả `enrichFailed > 0`: xử lý proxy/`YELP_FUSION_API_KEY` rồi chạy lại `seed`, **không** chuyển sang bước 2 khi item chưa được tạo. Nếu bước 2 lỗi: đọc `error.hint` + `status --json`; chỉ bật `daemon.js` sau khi 1 job thật đã `ACTION_DONE`.

`--dry-run` là **plan-only**: chỉ đọc DB + `core/policy.js`, in `plan[]` (`itemId/account/metro/pinnedProxy/alias/rating/textLen/policyPass/blockReason`), không claim item, không mở Chrome, không gọi Yelp. Dùng khi cần xem trước, không phải bước bắt buộc.

## 3. Bảng lệnh

| Lệnh | Việc | Ghi chú |
|---|---|---|
| `node agent/bin/cli.js status --json` | hiện trạng + next | read-only, không lock |
| `node agent/bin/cli.js doctor --json` | preflight môi trường | thêm `--probe` để test proxy |
| `node agent/bin/cli.js seed --from-legacy --dry-run --json` | xem sẽ nạp gì từ legacy | legacy archive dưới `_local/archive/` |
| `node agent/bin/cli.js seed --accounts <file> --targets <file> --limit 20 --json` | nạp việc | idempotent, auto-enrich mặc định |
| `node agent/bin/cli.js seed --accounts <file> --alias <A> --text "<B>" --json` | job lẻ, không cần targets file | auto-enrich nếu target thiếu |
| `node agent/bin/cli.js recon --limit 5 --json` | chỉ tầng 1 | `--account-id` để khoanh |
| `node agent/bin/cli.js act --limit 3 --json` | đăng thật | `--rate 0.5` nếu 429 |
| `node agent/bin/cli.js run --limit 3 --dry-run --json` | in kế hoạch | plan-only, không Chrome/mạng |
| `node agent/bin/cli.js run --limit 3 --json` | chạy thật cả 2 tầng | SOP chính |
| `node agent/bin/cli.js inspect --id <id> --json` | soi 1 item | có event + session summary |
| `node agent/bin/cli.js inspect --snapshot --json` | đọc drift snapshot | trả `head` + `missing` |
| `node agent/bin/cli.js retry-dead --state QUARANTINE --limit 3 --json` | mở khoá cách ly | `--code SCHEMA_DRIFT` để lọc |
| `node agent/bin/cli.js import-done --from-stage <dir> --all --json` | import lịch sử v4 | chỉ khi có bridge v4 cũ; truyền `<dir>` tường minh |
| `node agent/bin/cli.js clean --auto --json` | bảo trì + archive + WAL | **không VACUUM khi active** |
| `node agent/bin/cli.js clean --vacuum --json` | VACUUM thủ công | chỉ khi pause/không chạy batch |
| `node agent/bin/cli.js proxies --action status --json` | balance SocksNode + pool | không lộ key |
| `node agent/bin/cli.js proxies --action ensure --json` | tự lấy proxy khi pool < min | tốn bandwidth API |
| `node agent/bin/cli.js proxies --action fetch --count 3 --json` | lấy thêm proxy | dùng `--dry-run` trước |
| `node agent/bin/alert.js` | hook cảnh báo cục bộ | ghi `ALERT.json` + beep Windows |
| `node agent/bin/cli.js pause --reason "..."` / `resume` | dừng/tiếp | ghi khoá `PAUSED` trong bảng kv; worker đọc trước mỗi claim |
| `node agent/bin/cli.js observe --verify --json` | chấm cohort đến hạn (ẩn danh) | đọc `observer_checks` |
| `node agent/bin/cli.js observe --report --json` | tỷ lệ sống sót theo cohort/tag | read-only, không gọi mạng |
| `node agent/bin/cli.js observe --enrich --alias <alias> --json` | enrich target | cần pool observer riêng |
| `node agent/bin/daemon.js` | worker 24/7 | 1 SQLite, 1 vòng tuần tự |
| `node agent/bin/cli.js health --json` | health daemon | fallback SQLite nếu daemon tắt |
| `node agent/bin/soak.js --json --hours 24` | telemetry 24h | PASS/FAIL: RSS trend, lag <100ms, WAL drain |
| `npm test` | 120 test offline | phải xanh trước khi commit |

Flags chung: `--json --offline --data DIR --proxies FILE --config FILE --timeout-ms N --force-lock --allow-concurrent`.
`--offline` dùng mock adapter, không mạng/Chrome — dùng để test logic.

## 4. Cây quyết định theo Exit Code

| Exit | Ý nghĩa | Agent làm gì |
|---:|---|---|
| `0` | xong / không còn việc | `status`; nếu còn `ready` thì chạy tiếp batch nhỏ |
| `1` | config/usage/code | đọc `error.hint`, sửa config/flag; **không** retry mù |
| `2` | rate-limit / breaker / timeout | chờ backoff, giảm `--limit`/`--rate`, đổi proxy; progress đã lưu |
| `3` | `SCHEMA_DRIFT` | `inspect --snapshot --json` → đọc `missing` → sửa `agent/src/adapters/yelp.js` → test → `retry-dead --code SCHEMA_DRIFT` |
| `4` | cạn proxy / session hết hạn hàng loạt | `doctor --probe`; thay `_local/pools/proxies.txt`; re-auth; `retry-dead --state QUARANTINE` |

Ưu tiên khi nhiều mã cùng lúc: `1 > 3 > 4 > 2`.

## 5. Bản đồ file theo lỗi

| Muốn đổi | Sửa file |
|---|---|
| API/DOM Yelp (resolve/profile/verify/create) | `agent/src/adapters/yelp.js` |
| Hợp đồng dữ liệu recon/action | `agent/src/core/schema.js` |
| Cooldown/preflight duy nhất (seed + action) | `agent/src/core/policy.js` |
| Kế hoạch `--dry-run` (plan-only) | `agent/src/ops/preview.js` |
| Máy trạng thái, claim, lease, idempotency | `agent/src/state/bridge.js` |
| Session/proxy affinity, TTL | `agent/src/state/session.js` |
| Proxy parse/health/cooldown | `agent/src/state/proxies.js` |
| Pinned proxy health / re-pin | `agent/src/engines/recon.js` + `agent/src/state/proxies.js` |
| Chrome handoff TTL | `agent/src/core/browserSessions.js` + `agent/src/engines/runtimeFactory.js` |
| SocksNode API (fetch/balance) | `agent/src/state/proxiesApi.js` |
| Chọn account/nạp việc | `agent/src/state/seed.js` + `agent/src/state/legacy.js` |
| Import lịch sử | `agent/src/state/importDone.js` + `agent/src/state/bridge.js` (`seedDone`) |
| TLS/H2 fingerprint | `agent/src/net/fingerprint.js` + `agent/src/net/pool.js` |
| Dọn Chrome/profile mồ côi | `agent/src/ops/chrome.js` + `agent/src/core/cleanup.js` |
| Login farm / Chrome / CDP / tunnel | `agent/src/browser/loginfarm.js` (+ `tunnel/`, `http.js`, `cookies.js`) |
| Timeout/backoff/rate/concurrency | `agent/src/engines/orchestrator.js` + `config.yaml` |
| Log/redaction/snapshot | `agent/src/core/{log,redact,forensics,cpu}.js` |
| CLI/flags/exit code | `agent/src/cli/{args,commands,context,output}.js` |
| Daemon/worker | `agent/src/ops/daemon.js` + `agent/src/engines/daemonEngine.js` |
| Daemon/control | `agent/src/ops/{daemon,control,outbox,notify,maintenance}.js` |
| Worker loop / pause | `agent/src/engines/daemonEngine.js` + bảng kv |

Sau MỌI thay đổi: `npm test` và `node agent/bin/cli.js run --offline --limit 2 --dry-run --json`.

### 5.1. Ghi chú thực chiến

- `clean --auto` **không VACUUM** khi hệ thống active (chỉ `wal_checkpoint(TRUNCATE)`). VACUUM chỉ chạy khi `pause` + đáo hạn, hoặc `clean --vacuum` thủ công.
- `clean --auto` diệt Chrome mồ côi có `--user-data-dir` nằm trong `agent/data/tmp` + `--proxy-server=127.0.0.1` + `--remote-debugging-port`; không đụng Chrome cá nhân.
- `adapters.actionTransport: browser` (mặc định) chạy toàn bộ mutation trong Chrome thật. `impit`/`http` chỉ dùng để debug.
- Chrome handoff recon→action dùng `BrowserSessions` (`agent/src/core/browserSessions.js`): TTL `chrome.browserSessionTtlMs` (mặc định 120s), dọn trong housekeeping 60s, đóng khi `pause`/`stop`/`recycleAfter`. Khi transport là `browser`, `actionWatermark` hiệu lực bị ép về 1 để không giữ nhiều Chrome chờ.
- Pinned proxy được kiểm tra health trước khi dùng: `dead` → `PINNED_PROXY_DEAD` (quarantine, cần re-pin); đang cooldown → `PINNED_PROXY_COOLDOWN` (defer tới `health.until`, không đốt `attempts_recon`). `sticky_proxy_id` mới lưu full key; `proxy_session` giữ user/session suffix cho gateway.
- Magic link (`row.state=link`, kể cả màn hình `sending a login link`) là **exit bẩn**, không phải trạng thái account: recon báo fail exit cũ rồi xoay sang exit mới **cùng metro/vùng** bằng chứng cứ trong credential (`country/state/session` của pool `host:port:user:pass`, hoặc suffix `-city-<slug>` cho gateway `user:pass`); pool chỉ có `country-us` thì geo-IP exit được kiểm tra (`recon.verifyExitGeoOnRotate`, cache theo exit) trước khi pin, lệch/không xác minh được → dừng. Retry trên mã riêng `LINK_ROTATE_RETRY` (retryable, backoff `recon.linkRotateMs` mặc định 10 phút, **không** tính vào `breaker:recon`). Budget đếm theo account (`accounts.link_attempts`), reset chỉ khi login/profile thành công hoặc `retry-dead`; chạy `seed` thường **không** mở khoá. Hết `recon.linkMaxAttempts` (mặc định 2) mới đánh `needs_email` + quarantine item.
- Pacing dùng chung `core/policy.js`: account 18–36h **và tối đa 3 `ACTION_DONE`/7 ngày**; target gap `<30` → 24–48h, `30–150` → 12–24h, `>150` → 6–12h. Lockstep 72h. Co-review graph: tối đa 2 quán nhỏ dùng chung (`<50` review), bỏ qua quán `>=100`. `sameArea` là soft: metro → state → cross-metro (tối đa 1 bài ngoại vùng/nick, `payload.softWarnings=['cross_metro']`), IP/tz của nick không đổi.
- Observer chỉ trả `not_found` khi cả bucket filtered/removed và public feed đọc thành công. Feed lỗi/schema đổi → `unknown`, cohort giữ `checked_at = NULL` để retry; log `observer_feed_drift`.
- Mutation timeout hoặc CTA `Edit review` được đối chiếu qua `listMyReviews(ctx)` trước khi submit lại: có review → `ACTION_DONE` / `already`, không tạo drift snapshot.
- Cảnh báo cục bộ: `runner.hookCommand: "node agent/bin/alert.js"` → `agent/data/ALERT.json` + beep khi exit 2/3/4 hoặc `PAUSED_NEEDS_HUMAN`.
- SocksNode: key ở `agent/data/socksnode.json` (gitignored) hoặc env `SOCKSNODE_API_KEY`. Daemon tự gọi `proxies --action ensure` khi pool sống < `runner.proxyMin` (mặc định 3); không in key ra log.
- Pool đăng bài: `_local/pools/proxies.txt`; pool observer: `_local/pools/observers.txt` (phải khác ASN). Cả hai nằm ngoài cây git.

## 6. Quy trình tự sửa lỗi (bắt buộc, 4 bước)

```powershell
# 1) checkpoint
git add -A
git commit -m "checkpoint before auto-fix"

# 2) sửa tối thiểu (thường chỉ 1 file adapter/schema)
# 3) test offline + 1 batch mô phỏng
npm test
node agent/bin/cli.js run --offline --limit 2 --dry-run --json

# 4) nếu exit != 0 -> rollback ngay, dừng can thiệp
git reset --hard HEAD
```

Chỉ khi exit 0 mới được chạy thật `act --limit 1 --json`.
**Loop breaker:** tối đa 2 lần tự sửa cùng một mã lỗi trong 1 giờ. Lần thứ 3 → `pause --reason "loop breaker"` và báo người vận hành. Daemon tự tạo `PAUSED_NEEDS_HUMAN` sau 2 lần `SCHEMA_DRIFT` trong 1 giờ.

## 7. Sửa `SCHEMA_DRIFT` (quy trình chuẩn)

```powershell
node agent/bin/cli.js inspect --snapshot --json
# -> data.meta.missing: tên field/selector thiếu
# -> data.head: outline HTML đã strip script/style/svg/base64, che cookie/token
# sửa adapter, KHÔNG sửa snapshot
npm test
node agent/bin/cli.js retry-dead --code SCHEMA_DRIFT --limit 3 --json
node agent/bin/cli.js run --offline --limit 2 --dry-run --json
```

Snapshot ở `agent/data/debug_snapshots/latest_drift.{html,json}`. File HTML chỉ là **outline**; không có payload thật.

## 8. Xoay phiên & bàn giao

- Mỗi phiên agent tối đa **15–20 lượt gọi công cụ**. Chạm trần → dừng, ghi trạng thái vào commit message (hoặc `agent/data/logs/`), mở phiên mới.
- Phiên mới: `AGENTS.md` → `README.md` → `ARCHITECTURE.md` → `status --json` → làm tiếp.
- Trước khi đóng phiên ghi: đang ở state nào, lệnh cuối, exit code, việc kế tiếp, file vừa sửa.

## 9. Model routing

| Việc | Model |
|---|---|
| giám sát, `status`, chạy batch, đọc log | model nhanh/rẻ |
| `SCHEMA_DRIFT`, sửa parser, điều tra lạ | model suy luận sâu (đọc `missing` + `head`, không đọc cả file log) |
| quyết định `--all`, xoá dữ liệu, đổi proxy | người vận hành |

## 10. Vị trí dữ liệu

| File | Nội dung |
|---|---|
| `agent/data/bridge.db` | nguồn sự thật (WAL) |
| `agent/data/logs/` | log JSONL rotate |
| `agent/data/debug_snapshots/` | drift snapshot đã làm sạch |
| `agent/data/profiles/<sha1>` | Chrome profile theo tài khoản (không xoá) |
| `agent/data/PAUSED`, `PAUSED_NEEDS_HUMAN` | chốt dừng |
| `agent/data/archive/` | CSV lạnh của item đã xong/cách ly |
| `_local/pools/proxies.txt` | pool đăng bài (gitignored) |
| `_local/pools/observers.txt` | pool observer, khác ASN (gitignored) |
| `_local/archive/` | dữ liệu lịch sử đã đóng băng (legacy state.db, runs/logs cũ) |
| `config.yaml` | cấu hình duy nhất (strict schema) |
| `README.md`, `ARCHITECTURE.md` | 2 tài liệu dự án duy nhất |

`config.yaml` không chứa secret. Secret nằm ở `_local/pools/*.txt`, `agent/data/` (gitignored).
Lịch sử code cũ: tag `archive/pre-cleanup-c1b0dec`.
