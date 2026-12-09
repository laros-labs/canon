#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH"
ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT_DIR"

if [ -f "dist/cli/bin.js" ]; then
  exec node dist/cli/bin.js hook pre-tool --format antigravity
fi

if command -v bun >/dev/null 2>&1; then
  exec bun src/cli/bin.ts hook pre-tool --format antigravity
fi

printf '{"decision":"deny","reason":"canon hook pre-tool: dist/cli/bin.js is not built and bun is unavailable."}\n'
