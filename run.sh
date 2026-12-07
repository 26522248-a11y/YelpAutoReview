#!/usr/bin/env sh
# One-click launcher for Linux/macOS. Same steps as run.bat.
set -u
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "[LOI] Chua cai Node.js 22-24. Cai tu https://nodejs.org roi chay lai."
  exit 1
fi

NODE_MAJOR=$(node -v | sed 's/^v//' | cut -d. -f1)
if [ "$NODE_MAJOR" -lt 22 ] || [ "$NODE_MAJOR" -ge 25 ]; then
  echo "[LOI] Node $(node -v) khong duoc ho tro. Can >=22 <25."
  exit 1
fi

if [ ! -f package.json ]; then
  echo "[LOI] Khong thay package.json. Chay file nay trong thu muc goc."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Dang cai dependency..."
  npm ci --no-audit --no-fund || exit 1
fi

if [ ! -f config.json ] && [ -f config.example.json ]; then
  cp config.example.json config.json
  echo "Da tao config.json tu config.example.json"
fi

echo "Kiem tra moi truong..."
node runner/run.js doctor || { echo "[LOI] Preflight that bai. Lam theo goi y o tren."; exit 2; }

if [ $# -eq 0 ]; then
  node runner/run.js run --resume
else
  node runner/run.js run --source "$1" --resume
fi
RC=$?
echo
echo "Ket thuc voi ma $RC. Bao cao: runs/report.json ; loi dong: data/failed_items.jsonl"
exit $RC
