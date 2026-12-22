#!/bin/bash
# Checks that must pass before a PR. Used by the Stop hook and by CI.
# Runs from a fresh clone and needs no real credentials.
cd "$(dirname "$0")/.." || exit 1

# Install only when node_modules is missing or older than the lockfile.
if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci --no-audit --no-fund || { echo "FAILED: npm ci"; exit 1; }
fi

failed=()
run() {
  local name="$1"; shift
  echo "== $name"
  "$@" || failed+=("$name")
}

# Start the real server with fake settings: it must boot, answer /health and
# refuse an anonymous API request. Catches backend errors the unit tests miss.
smoke() (
  port="${SMOKE_PORT:-3999}"
  log="$(mktemp)"
  PORT="$port" RESIDENT_SYNC=off NODE_ENV=test APP_URL="http://localhost:$port" \
    SUPABASE_URL=http://127.0.0.1:9 SUPABASE_SERVICE_KEY=fake-service-key \
    SESSION_SECRET=fake-session-secret-0123456789abcdef \
    TOKEN_ENCRYPTION_KEY=fake-encryption-key-0123456789abcdef \
    node server.js >"$log" 2>&1 &
  pid=$!
  trap 'kill "$pid" 2>/dev/null; rm -f "$log"' EXIT

  for _ in $(seq 50); do
    kill -0 "$pid" 2>/dev/null || break
    curl -sf --noproxy localhost "http://localhost:$port/health" >/dev/null && break
    sleep 0.2
  done
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "server exited:"; cat "$log"; exit 1
  fi

  code="$(curl -s --noproxy localhost -o /dev/null -w '%{http_code}' "http://localhost:$port/api/user/me")"
  [ "$code" = "401" ] || { echo "GET /api/user/me returned $code, expected 401"; cat "$log"; exit 1; }
)

run "tests" npm test
run "type check" npx tsc --noEmit -p tsconfig.json
run "build" npm run build
run "server smoke test" smoke

if [ ${#failed[@]} -gt 0 ]; then
  printf 'FAILED: %s\n' "${failed[@]}"
  exit 1
fi
echo "All checks passed"
