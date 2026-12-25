#!/usr/bin/env bash
# micro-penguin-duck — one-time setup.
#
#   ./install.sh
#
# Installs the app's packages, fetches the robot's 3D model and Pollen's
# official policies (neither is ours to redistribute, so they are downloaded
# from their source and checked), and builds the app. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")"

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[31m%s\033[0m\n\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js is not installed. Install version 24 or newer (on a Mac: brew install node), then run ./install.sh again."
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 24 ] || fail "Node.js $(node -v) is too old: the app needs version 24 or newer (on a Mac: brew upgrade node)."
command -v npm >/dev/null 2>&1 || fail "npm is missing. It normally comes with Node.js: reinstall Node.js, then run ./install.sh again."
command -v git >/dev/null 2>&1 || fail "git is not installed. It is needed once, to fetch the robot's 3D model (on a Mac: xcode-select --install)."

say "1/3  Installing the app's packages"
if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

say "2/3  Fetching the robot model and the official policies"
npm run --silent prepare-assets

say "3/3  Building the app"
npm run --silent build

say "Ready."
printf '  Start it with:   ./start.sh\n\n'
