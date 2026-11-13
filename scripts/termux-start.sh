#!/data/data/com.termux/files/usr/bin/bash
# One-tap launcher for Android (Termux). First run installs Node.js.
set -e
command -v node >/dev/null 2>&1 || pkg install -y nodejs-lts
termux-wake-lock 2>/dev/null || true   # keep the engine alive with the screen off
cd "$(dirname "$0")/.."
exec node dist/echolink.mjs --data "$HOME/.echolink" "$@"
