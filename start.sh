#!/usr/bin/env bash
# micro-penguin-duck — start the app.
#
#   ./start.sh                  open it on http://localhost:4747
#   ./start.sh --port 5000      another port
#   ./start.sh --name studio.local   show phones this name instead of the computer's numbers
#   ./start.sh --no-open        do not open the browser
#   ./start.sh --dev            rebuild the screens live while you edit them
#
# The first start sets everything up (the same as ./install.sh).
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d node_modules ] || [ ! -f public/model/render/feet.json ] || [ ! -f public/policies/official/manifest.json ]; then
  ./install.sh
elif [ ! -f dist/index.html ]; then
  case " $* " in *" --dev "*) ;; *) npm run --silent build ;; esac
fi

command -v node >/dev/null 2>&1 || { printf '\nNode.js is not installed. Run ./install.sh to see what is needed.\n\n' >&2; exit 1; }
exec node --disable-warning=ExperimentalWarning server/main.ts "$@"
