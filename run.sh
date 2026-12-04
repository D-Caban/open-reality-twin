#!/usr/bin/env bash
# One app: build the viewer (if needed) and serve it from the API on http://127.0.0.1:8787
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
if [[ ! -f "$ROOT/web/dist/index.html" || -n "${REBUILD:-}" ]]; then
  (cd "$ROOT/web" && npm install --no-audit --no-fund && npm run build)
fi
export ORT_WEB_DIST="$ROOT/web/dist"
echo "Open http://127.0.0.1:8787  (sample: http://127.0.0.1:8787/?sample=warehouse)"
exec "$ROOT/api/run.sh" "$@"
