# AGENTS.md — vận hành pipeline agent-native

> Đọc file này trước mọi thao tác. Sau đó đọc `HANDOFF.md` + chạy `node agent/bin/cli.js status --json`.
> Repo: `C:\Users\Administrator\yelp-VPS1-test`. Mọi lệnh dưới đây chạy từ repo root.

## 1. Hệ thống là gì

Hai tầng tách rời qua SQLite WAL (`agent/data/bridge.db`):
`Recon` (login/validate session + resolve target, read-only) → `Action` (post review, chậm, có rate limit).
Long-lived worker (`agent/bin/daemon.js`) chạy 24/7, một vòng tuần tự (concurrency = 1). Tự khởi động lại do service manager của OS (NSSM/systemd) đảm nhận — xem `docs/OPS_SERVICE.md`.
CLI là giao diện duy nhất cho agent. Không có prompt, không có stdin, không có "yes/no".

## 2. Luật cứng

1. Không bao giờ chạy `--all` khi chưa `--dry-run`. Mặc định luôn là `--limit 10`.
2. Mọi lệnh phải có `--json`. stdout chỉ có 1 object JSON; log nằm ở `agent/data/logs/agent-YYYY-MM-DD.log`.
3. Không sửa `bridge.db` bằng tay. Chỉ `reset/retry-dead/clean`.
4. Không commit/in ra: `agent/data/`, `proxies.txt`, `autoreview/.env`, cookie/token. Log đã mask; vẫn không dán log thô vào chat.
5. `PAUSED_NEEDS_HUMAN` là chốt an toàn: không xoá nếu chưa đọc `agent/data/logs/runner.log` + `status`.
6. Sửa code phải theo mục 6 (checkpoint → sửa → test → rollback nếu fail).
7. **Lần chạy thật đầu tiên: `runner.autoFix=false`.** Không cho agent tự vá parser. Chỉ bật `autoFix` sau khi adapter thật đã khớp ít nhất 1 batch thật.

## 2.1. Chạy thật thăm dò (bắt buộc, tuần tự)

```powershell
# 0) tắt tự sửa code trong config.yaml
#    runner.autoFix: false   (mặc định)

# 1) preflight + proxy sống
node agent/bin/cli.js doctor --probe --json          # phải exit 0, probe ok

# 2) 1 item, không mutation (Recon thật + Action mô phỏng)
node agent/bin/cli.js run --limit 1 --dry-run --json # phải exit 0
node agent/bin/cli.js status --json                  # ready.action = 1, item vẫn RECON_PASSED

# 3) đúng 1 mutation thật
node agent/bin/cli.js run --limit 1 --json           # phải exit 0
node agent/bin/cli.js inspect --state ACTION_DONE --limit 1 --json
# đối chiếu review trên Yelp (đúng biz/rating/text, không bị lọc ngay)

# 4) chỉ khi (2)+(3) sạch mới bật daemon
node agent/bin/daemon.js
# restart do NSSM/systemd quan ly, xem docs/OPS_SERVICE.md
```

Nếu bước 1–3 lỗi: **dừng**, đọc `error.hint` + snapshot, sửa tay, test, rồi làm lại từ (1). Không bật `daemon.js` khi chưa qua (3).

## 3. Bảng lệnh

| Lệnh | Việc | Ghi chú |
|---|---|---|
| `node agent/bin/cli.js status --json` | hiện trạng + next | read-only, không lock |
| `node agent/bin/cli.js doctor --json` | preflight môi trường | thêm `--probe` để test proxy |
| `node agent/bin/cli.js seed --from-legacy --dry-run --json` | xem sẽ nạp gì | `--all` mới nạp hết |
| `node agent/bin/cli.js seed --accounts inbox.txt --targets maps.txt --limit 20 --json` | nạp việc | idempotent |
| `node agent/bin/cli.js recon --limit 5 --json` | chỉ tầng 1 | `--account-id` để khoanh |
| `node agent/bin/cli.js act --limit 3 --dry-run --json` | mô phỏng tầng 2 | không gửi mutation |
| `node agent/bin/cli.js act --limit 3 --json` | đăng thật | `--rate 0.5` nếu 429 |
| `node agent/bin/cli.js run --limit 3 --dry-run --json` | cả 2 tầng, mô phỏng | dùng để test sau sửa code |
| `node agent/bin/cli.js inspect --id <id> --json` | soi 1 item | có event + session summary |
| `node agent/bin/cli.js inspect --snapshot --json` | đọc drift snapshot | trả `head` + `missing` |
| `node agent/bin/cli.js retry-dead --state QUARANTINE --limit 3 --json` | mở khoá cách ly | `--code SCHEMA_DRIFT` để lọc |
| `node agent/bin/cli.js import-done --from-stage stage/data --all --json` | import lịch sử `ACTION_DONE` từ stage v4 | khoá idempotency, không bắn trùng |
| `node agent/bin/cli.js clean --auto --json` | bảo trì + archive + WAL | **không VACUUM khi active** |
| `node agent/bin/cli.js clean --vacuum --json` | VACUUM thủ công | chỉ khi pause/không chạy batch |
| `node agent/bin/cli.js proxies --action status --json` | balance SocksNode + pool | không lộ key |
| `node agent/bin/cli.js proxies --action ensure --json` | tự lấy proxy khi pool < min | tốn bandwidth API |
| `node agent/bin/cli.js proxies --action fetch --count 3 --json` | lấy thêm proxy | dùng `--dry-run` trước |
| `node agent/bin/alert.js` | hook cảnh báo cục bộ | ghi `ALERT.json` + beep Windows |
| `node agent/bin/cli.js pause --reason "..."` / `resume` | dừng/tiếp | ghi khóa `PAUSED` trong bảng kv; worker đọc trước mỗi claim |
| `node agent/bin/daemon.js` | **long-lived worker 24/7** | 1 SQLite, 1 vòng tuần tự (concurrency = 1) |
| `node agent/bin/cli.js health --json` | health daemon nóng | fallback SQLite nếu daemon tắt |
| `nssm restart YelpAgent` / `systemctl restart yelp-agent` | service manager | xem `docs/OPS_SERVICE.md` |
| `node agent/bin/soak.js --json --hours 24` | đọc telemetry 24h | PASS/FAIL: RSS trend, lag <100ms, WAL drain |
| `npm run test:agent` | 41 test offline | phải xanh trước khi commit |

Flags chung: `--json --offline --data DIR --proxies FILE --config FILE --timeout-ms N --force-lock --allow-concurrent`.
`--offline` dùng mock adapter, không mạng/Chrome — dùng để test logic.

## 4. Cây quyết định theo Exit Code

| Exit | Ý nghĩa | Agent làm gì |
|---:|---|---|
| `0` | xong / không còn việc | `status`; nếu còn `ready` thì chạy tiếp batch nhỏ |
| `1` | config/usage/code | đọc `error.hint`, sửa config/flag; **không** retry mù |
| `2` | rate-limit / breaker / timeout | chờ backoff, giảm `--limit`/`--rate`, đổi proxy; progress đã lưu |
| `3` | `SCHEMA_DRIFT` | `inspect --snapshot --json` → đọc `missing` → sửa `agent/src/adapters/yelp.js` → test → `retry-dead --code SCHEMA_DRIFT` |
| `4` | cạn proxy / session hết hạn hàng loạt | `doctor --probe`; thay `proxies.txt`; re-auth; `retry-dead --state QUARANTINE` |

Ưu tiên khi nhiều mã cùng lúc: `1 > 3 > 4 > 2`.

## 5. Bản đồ file theo lỗi

| Muốn đổi | Sửa file |
|---|---|
| API/DOM Yelp (resolve/profile/verify/create) | `agent/src/adapters/yelp.js` |
| Hợp đồng dữ liệu recon/action | `agent/src/core/schema.js` |
| Máy trạng thái, claim, lease, idempotency | `agent/src/state/bridge.js` |
| Session/proxy affinity, TTL | `agent/src/state/session.js` |
| Proxy parse/health/cooldown | `agent/src/state/proxies.js` |
| SocksNode API (fetch/balance) | `agent/src/state/proxiesApi.js` |
| Chọn account/nạp việc | `agent/src/state/seed.js` + `agent/src/state/legacy.js` |
| Import lịch sử stage v4 | `agent/src/state/importDone.js` + `agent/src/state/bridge.js` (`seedDone`) |
| TLS/H2 fingerprint | `agent/src/net/fingerprint.js` + `agent/src/net/pool.js` |
| Dọn Chrome/profile mồ côi | `agent/src/ops/chrome.js` + `agent/src/core/cleanup.js` |
| Timeout/backoff/rate/concurrency | `agent/src/engines/orchestrator.js` + `config.yaml` |
| Log/redaction/snapshot | `agent/src/core/{log,redact,forensics,cpu}.js` |
| CLI/flags/exit code | `agent/src/cli/{args,commands,context,output}.js` |
| Daemon/worker | `agent/src/ops/daemon.js` + `agent/src/engines/daemonEngine.js` |
| Daemon/control | `agent/src/ops/{daemon,control,outbox,notify,maintenance}.js` |
| Worker loop / pause | `agent/src/engines/daemonEngine.js` + bảng kv |

Sau MỌI thay đổi: `node --test agent/test/agent.test.js` và `node agent/bin/cli.js run --offline --limit 2 --dry-run --json`.

### 5.1. Ghi chú thực chiến

- `clean --auto` **không VACUUM** khi hệ thống active (chỉ `wal_checkpoint(TRUNCATE)`). VACUUM chỉ chạy khi `pause` + đáo hạn, hoặc `clean --vacuum` thủ công.
- `clean --auto` diệt Chrome mồ côi có `--user-data-dir` nằm trong `agent/data/tmp` + `--proxy-server=127.0.0.1` + `--remote-debugging-port`; không đụng Chrome cá nhân.
- `adapters.actionTransport: impit` (mặc định) dùng Chrome TLS thật qua `impit`; `http` là Node OpenSSL + fingerprint giả lập; `browser` chạy `createReview` trong Chrome (chậm hơn, cần desktop session).
- Cảnh báo cục bộ: `runner.hookCommand: "node agent/bin/alert.js"` → `agent/data/ALERT.json` + beep khi exit 2/3/4 hoặc `PAUSED_NEEDS_HUMAN`.
- SocksNode: key nằm ở `agent/data/socksnode.json` (gitignored) hoặc env `SOCKSNODE_API_KEY`. Daemon tự gọi `proxies --action ensure` khi pool sống < `runner.proxyMin` (mặc định 3); không in key ra log. `--action status` xem balance (không tốn GB).

## 6. Quy trình tự sửa lỗi (bắt buộc, 4 bước)

```powershell
# 1) checkpoint
git add -A
git commit -m "checkpoint before auto-fix"

# 2) sửa tối thiểu (thường chỉ 1 file adapter/schema)
# 3) test offline + 1 batch mô phỏng
node --test agent/test/agent.test.js
node agent/bin/cli.js run --offline --limit 2 --dry-run --json

# 4) nếu exit != 0 -> rollback ngay, dừng can thiệp
git reset --hard HEAD
```

Chỉ khi exit 0 mới được chạy thật `act --limit 1 --json`.
**Loop breaker:** tối đa 2 lần tự sửa cùng một mã lỗi trong 1 giờ. Lần thứ 3 → `pause --reason "loop breaker"` và báo người vận hành. Daemon tự tạo `PAUSED_NEEDS_HUMAN` sau 2 lần `SCHEMA_DRIFT` trong 1 giờ.
**Lần chạy thật đầu tiên:** `runner.autoFix: false` (mặc định). Drift chỉ tạo `PAUSED_NEEDS_HUMAN` + `ALERT.json`, **không tự gọi hook sửa code**. Bật `autoFix: true` chỉ sau khi batch thật 1 item đã pass.

## 7. Sửa `SCHEMA_DRIFT` (quy trình chuẩn)

```powershell
node agent/bin/cli.js inspect --snapshot --json
# -> data.meta.missing: tên field/selector thiếu
# -> data.head: outline HTML đã strip script/style/svg/base64, che cookie/token
# sửa adapter, KHÔNG sửa snapshot
node --test agent/test/agent.test.js
node agent/bin/cli.js retry-dead --code SCHEMA_DRIFT --limit 3 --json
node agent/bin/cli.js run --offline --limit 2 --dry-run --json
```

Snapshot nằm ở `agent/data/debug_snapshots/latest_drift.{html,json}`. File HTML chỉ là **outline**; không có payload thật.

## 8. Xoay phiên & bàn giao

- Mỗi phiên agent tối đa **15–20 lượt gọi công cụ**. Chạm trần → dừng, cập nhật `HANDOFF.md` 5–10 dòng, mở phiên mới.
- Phiên mới: `AGENTS.md` → `HANDOFF.md` → `status --json` → làm tiếp.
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
| `agent/data/telemetry.jsonl` | RSS/CPU/handles/throughput |
| `agent/data/runner.pid` | service manager / ops đọc |
| `agent/data/PAUSED`, `PAUSED_NEEDS_HUMAN` | chốt dừng |
| `agent/data/archive/` | CSV lạnh của item đã xong/cách ly |
| `config.yaml` | cấu hình duy nhất (agent + runner) — schema nghiêm ngặt |

`config.yaml` không chứa secret. Secret nằm ở `proxies.txt`, `autoreview/.env`, `agent/data/` (đều gitignored).
