# Kiến trúc — Yelp Agent

Một SQLite WAL là nguồn sự thật; CLI và daemon chỉ là hai cách chạy cùng một máy trạng thái. Recon và Action không gọi nhau — chúng gặp nhau qua hàng `items`.

## 1. Thực thể lõi

| Thực thể | Nơi lưu | Vai trò |
|---|---|---|
| `items` | `bridge.db` | Một việc = (account, target). Giữ `state`, `payload_json`, `session_json`, `result_json`, `drift_json`, lease |
| `accounts` | `bridge.db` | Tài khoản + `city/tz/locale/metro`, `sticky_proxy_id`, `profile_dir`, `review_count` |
| `targets` | `bridge.db` | Quán: `biz`, `city`, `hours_json`, `review_count` (từ `observe --enrich`) |
| `observer_checks` | `bridge.db` | Cohort 1/3/7/30 ngày cho mỗi `review_encid`, `config_tag` không chứa email |
| Chrome profile | `agent/data/profiles/<sha1(email)>` | Cookie/session thật; recon tái dùng, không xoá |
| `events`, `runs`, `kv` | `bridge.db` | Nhật ký, lịch sử lệnh, cờ pause/breaker/pace |

## 2. Trạng thái item

| Từ | Sang | Điều kiện |
|---|---|---|
| `NEW` | `RECON_LOCKED` | Recon claim (lease 120s) |
| `RECON_LOCKED` | `RECON_PASSED` | Session hợp lệ + target đủ `biz/city/hours` |
| `RECON_LOCKED` | `RECON_FAILED` | Lỗi tạm (timeout/proxy/session) → backoff |
| `RECON_LOCKED` | `QUARANTINE` | Lỗi vĩnh viễn (geo unpinned, target chưa enrich, hết attempts) |
| `RECON_PASSED` | `ACTION_LOCKED` | Action claim (lease 180s) |
| `ACTION_LOCKED` | `ACTION_DONE` | Có `encid` (body hoặc redirect `review_share`) |
| `ACTION_LOCKED` | `ACTION_RETRY` | Lỗi tạm, còn attempts |
| `ACTION_LOCKED` | `QUARANTINE` | Drift/cần email/hết attempts |
| `ACTION_LOCKED` | `NEW` | Session hết hạn / proxy chết → recon lại |
| `QUARANTINE` | `NEW` | Chỉ khi `retry-dead` có chủ đích |

Bất biến: mọi transition là `UPDATE ... WHERE state IN (...)`; `UNIQUE(account,target)` + `idem_key` chặn đăng trùng; `ACTION_DONE` là terminal.

## 3. Một đường trace end-to-end

```
agent/bin/cli.js run --limit 1
  → src/cli/context.js            load config, mở bridge.db, dọn pid stale
  → src/engines/orchestrator.js   chạy loop recon + loop action song song
      → src/engines/recon.js      openProfile / login → freeze SessionContext
                                  (accounts.metro, sticky proxy, tz/locale)
      → src/engines/action.js     claim item RECON_PASSED → policy preflight → create()
          → src/adapters/yelp.js  _createInBrowser: search → /biz → form
                                  → _selectStar (CDP mouse) → gõ text → Post
                                  → _networkTap bắt CreateReview / redirect
          → src/browser/loginfarm.js  Chrome + CDP + login farm + proxy tunnel
      → src/state/bridge.js       ACTION_DONE + scheduleObserverChecks
  → src/engines/observer.js       (sau 1/3/7/30 ngày) đọc bucket ẩn danh
```

`config.yaml` không chứa secret. Secret/proxy: `_local/pools/*.txt`.

## 4. Thứ tự ưu tiên cấu hình

`DEFAULTS (src/core/config.js)  <  config.yaml  <  biến môi trường  <  CLI flags`

Config sai kiểu/khóa lạ bị từ chối ngay khi boot (`strict schema`). `AGENT_DATA`, `AGENT_PROXIES`, `AGENT_CONFIG`, `AGENT_OFFLINE` là các env được hỗ trợ.

## 5. Nguyên tắc vận hành

- **Một entrypoint**: `agent/bin/cli.js`. Daemon chỉ là vòng lặp gọi cùng engine.
- **Fail loud**: lỗi phân loại thành mã rõ (`SCHEMA_DRIFT`, `CHALLENGE_BLOCKED`, `PROFILE_CHECK_TIMEOUT`…), kèm snapshot đã sanitize.
- **Không xoay IP khi bị thách thức**: giữ sticky exit, đặt cooldown, tránh tín hiệu ATO.
- **Home cố định**: `accounts.metro` là neo; đổi metro bị chặn (`ACCOUNT_GEO_UNPINNED`).
- **Đo hậu kiểm**: mỗi review thành công sinh 4 cohort `observer_checks` (1/3/7/30 ngày).
- **Dừng an toàn**: `pause`, `PAUSED_NEEDS_HUMAN`, breaker lưu trong `kv` và tự reset khi cũ.
