#!/usr/bin/env bash
set -euo pipefail
export LD_LIBRARY_PATH="${HOME}/.local/lib:${LD_LIBRARY_PATH:-}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

# use api/.venv when it exists (see README); otherwise the current Python must have `pip install -e ".[all]"` done
if [[ -d "$ROOT/.venv" ]]; then
  # shellcheck disable=SC1091
  source "$ROOT/.venv/bin/activate"
elif ! python3 -c "import seg3d, fastapi" 2>/dev/null; then
  echo "Install the API first: cd api && python3 -m venv .venv && . .venv/bin/activate && pip install -e '.[all]'" >&2
  exit 1
fi
exec uvicorn app.main:app --host 127.0.0.1 --port 8787 "$@"
