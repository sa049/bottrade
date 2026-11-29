#!/data/data/com.termux/files/usr/bin/bash
# TickDeck for Termux — installs Node, prepares .env and starts the desk.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "TickDeck · Termux setup"
if ! command -v pkg >/dev/null 2>&1; then
  echo "This script is for Termux (pkg not found). On a desktop use: npm start" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js (one time, a few hundred MB)…"
  pkg update -y
  pkg install -y nodejs
fi

if ! command -v termux-wake-lock >/dev/null 2>&1; then
  echo "Tip: pkg install termux-api to keep the bot alive when the screen sleeps."
fi

node -e "const [a,b]=process.versions.node.split('.').map(Number); if(a<22||(a===22&&b<5)){console.error('Node 22.5+ required, found '+process.versions.node);process.exit(1)}"

[ -f .env ] || { cp .env.example .env; echo "Created .env from .env.example"; }

mkdir -p data

command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true

echo
echo "Starting the desk on http://127.0.0.1:8080"
echo "Open that address in your phone browser. Ctrl-C stops the bot."
echo
exec node cli.js start --port "${PORT:-8080}"
