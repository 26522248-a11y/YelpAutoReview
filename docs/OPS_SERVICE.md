# VẬN HÀNH DAEMON BẰNG SERVICE MANAGER (NSSM / systemd)

Từ refactor `lean-core`, repo **không còn watchdog nội bộ**. Việc giữ tiến trình
sống và khởi động lại khi treo thuộc về service manager của hệ điều hành.

Daemon cung cấp:

- `agent/data/runner.pid` — PID hiện tại (service manager/ops đọc).
- `GET http://127.0.0.1:4789/health` — `{ ok, pid, uptimeSec, paused, queueCounts }`.
- `kv['PAUSED']` trong `agent/data/bridge.db` — công tắc dừng/tiếp do CLI ghi.
- `agent/data/PAUSED_NEEDS_HUMAN` — chốt dừng khi disk guard kích hoạt.

Nếu tiến trình chết, **không** có gì tự spawn lại ngoài service manager.

---

## Windows — NSSM

```powershell
# 1) cài NSSM (một lần), ví dụ: choco install nssm
# 2) tạo service
nssm install YelpAgent "C:\Program Files\nodejs\node.exe" "C:\Users\Administrator\yelp-VPS1-test\agent\bin\daemon.js"
nssm set YelpAgent AppDirectory "C:\Users\Administrator\yelp-VPS1-test"
nssm set YelpAgent AppStdout "C:\Users\Administrator\yelp-VPS1-test\agent\data\logs\service.out.log"
nssm set YelpAgent AppStderr "C:\Users\Administrator\yelp-VPS1-test\agent\data\logs\service.err.log"
nssm set YelpAgent AppRotateFiles 1
nssm set YelpAgent AppRotateBytes 10485760
nssm set YelpAgent Start SERVICE_AUTO_START
nssm set YelpAgent AppExit Default Restart
nssm set YelpAgent AppRestartDelay 5000
nssm set YelpAgent AppThrottle 10000

# 3) chạy
nssm start YelpAgent
nssm status YelpAgent
```

Kiểm tra sức khoẻ:

```powershell
Invoke-RestMethod http://127.0.0.1:4789/health
node agent/bin/cli.js status --json
```

Dừng/khởi động lại (sau khi đã duyệt diff):

```powershell
nssm stop YelpAgent
nssm restart YelpAgent
```

---

## Linux — systemd

```ini
# /etc/systemd/system/yelp-agent.service
[Unit]
Description=Yelp agent worker
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/yelp-VPS1-test
ExecStart=/usr/bin/node /opt/yelp-VPS1-test/agent/bin/daemon.js
Restart=always
RestartSec=5
StartLimitIntervalSec=600
StartLimitBurst=10
KillSignal=SIGTERM
TimeoutStopSec=90
User=yelp
Group=yelp

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now yelp-agent
sudo systemctl status yelp-agent
journalctl -u yelp-agent -f
```

---

## Tạm dừng công việc mà không dừng tiến trình

```bash
node agent/bin/cli.js pause --reason "maintenance" --json
node agent/bin/cli.js status --json     # paused.active = true
node agent/bin/cli.js resume --json
```

Pause ghi `kv['PAUSED']='1'`; worker đọc khoá này trước **mỗi** lần claim nên
không cần bắn tín hiệu vào tiến trình.

---

## Sự cố thường gặp

| Triệu chứng | Kiểm tra |
|---|---|
| `/health` không trả lời | `nssm status` / `systemctl status`; xem log service |
| `paused: true` ngoài ý muốn | `PAUSED_NEEDS_HUMAN` (disk guard) hoặc `kv['PAUSED']` |
| Restart loop | xem `logs/agent-*.log`; sửa config/test trước khi restart |
| DB bị khoá | `agent/data/agent.lock` của tiến trình đã chết; service manager restart sẽ dọn |
