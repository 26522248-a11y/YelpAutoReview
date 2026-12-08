#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

echo "============================================"
echo " Yelp unified pipeline - 1-click launcher"
echo "============================================"

if ! command -v node >/dev/null 2>&1; then
  echo "[X] Khong tim thay Node.js. Cai Node 22 LTS hoac 24: https://nodejs.org"
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "[X] Node qua cu ($NODE_MAJOR). Can Node 22+."
  exit 1
fi

if [ ! -d autoreview/node_modules/yaml ]; then
  echo "[*] Cai dependency..."
  (cd autoreview && npm ci --no-audit --no-fund) || (cd autoreview && npm install --no-audit --no-fund)
fi

if [ ! -f autoreview/config.yaml ] && [ -f autoreview/config.example.yaml ]; then
  cp autoreview/config.example.yaml autoreview/config.yaml
  echo "[*] Da tao autoreview/config.yaml"
fi
if [ ! -f autoreview/.env ] && [ -f autoreview/.env.example ]; then
  cp autoreview/.env.example autoreview/.env
  echo "[*] Da tao autoreview/.env"
fi

case "${1:-}" in
  doctor|login|post|verify|report|bench|proxies|dlq|import|resolve|cycle)
    exec node pipeline/cli.js "$@"
    ;;
  *)
    echo "[*] Pre-flight..."
    node pipeline/cli.js doctor
    echo "[*] Chay cycle..."
    exec node pipeline/cli.js cycle "$@"
    ;;
esac
