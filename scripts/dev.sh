#!/usr/bin/env bash
# The local dev deployment: start | stop | restart | status | logs.
#
# `start` builds the TypeScript packages, then spawns the supervisor
# (packages/deploy/scripts/dev-server.mjs) which provisions and boots the whole
# chain — migrate → context-service → ingest → runtime-migrate → mastra-app — and
# owns the child processes. State (bundle, issuer keys, data volumes, logs) lives
# in .dev/ so a restart keeps the deployment's data.
#
#   scripts/dev.sh start [--rebuild] [--fresh]
#     --rebuild  re-render the bundle with `fde build` (spec/contract changes)
#     --fresh    wipe .dev/ first: new bundle, new keys, empty data volumes
#   scripts/dev.sh stop | restart [--rebuild] [--fresh] | status | logs
#
# The model endpoint defaults to a deterministic local stand-in; point at a real
# one by exporting FDE_MODEL_BASE_URL (and FDE_MODEL_API_KEY) before `start`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

STATE_DIR="$ROOT/.dev"
PID_FILE="$STATE_DIR/supervisor.pid"
LOG_FILE="$STATE_DIR/logs/supervisor.log"
SUPERVISOR="packages/deploy/scripts/dev-server.mjs"

APP_PORT=4111
CONTEXT_PORT=8011

pid_alive() {
  [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

usage() {
  sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

wait_ready() {
  local deadline=$((SECONDS + 150))
  while (( SECONDS < deadline )); do
    if ! pid_alive; then
      echo "start failed — the supervisor exited. Last log lines:" >&2
      tail -n 40 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      exit 1
    fi
    # context-service answers degraded (200) until the ingest job has finished, so a
    # bare 200 is not enough: wait for the status itself.
    if curl -sf --max-time 2 "http://127.0.0.1:$CONTEXT_PORT/readyz" | grep -q '"status":"ready"' \
      && curl -sf --max-time 2 "http://127.0.0.1:$APP_PORT/readyz" | grep -q '"status":"ready"'; then
      return 0
    fi
    sleep 1
  done
  echo "the deployment did not answer readiness within 150s; see ${LOG_FILE#$ROOT/}" >&2
  exit 1
}

cmd_start() {
  local fresh=0 rebuild=0
  for arg in "$@"; do
    case "$arg" in
      --fresh) fresh=1 ;;
      --rebuild) rebuild=1 ;;
      *) echo "unknown flag: $arg" >&2; usage 2 ;;
    esac
  done

  if pid_alive; then
    echo "already running (pid $(cat "$PID_FILE")) — use \`restart\` or \`stop\` first"
    exit 0
  fi

  (( fresh == 1 )) && rm -rf "$STATE_DIR"
  mkdir -p "$(dirname "$LOG_FILE")"

  if [[ ! -d "$ROOT/node_modules" ]]; then
    pnpm install
  fi
  # The CLI bin and the deploy runner are dist/: build so a restart runs current code.
  pnpm build

  if [[ ! -x "$ROOT/services/context-service/.venv/bin/python" ]]; then
    echo "warning: services/context-service/.venv is missing; the deployment will use python3," >&2
    echo "  which needs the service's dependencies. Create the venv with:" >&2
    echo "  cd services/context-service && uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e '.[dev]'" >&2
  fi

  local extra=""
  (( rebuild == 1 )) && extra="--rebuild"
  nohup node "$SUPERVISOR" --state "$STATE_DIR" $extra >>"$LOG_FILE" 2>&1 &
  echo $! >"$PID_FILE"
  echo "starting (pid $(cat "$PID_FILE")); log: ${LOG_FILE#$ROOT/}"

  wait_ready
  echo ""
  echo "the deployment is up:"
  echo "  mastra-app      http://127.0.0.1:$APP_PORT  (Run API: POST /v1/runs)"
  echo "  context-service http://127.0.0.1:$CONTEXT_PORT  (/readyz: $(curl -s --max-time 2 "http://127.0.0.1:$CONTEXT_PORT/readyz"))"
}

cmd_stop() {
  if pid_alive; then
    kill "$(cat "$PID_FILE")"
    # The supervisor stops the deployment's children before it exits.
    local waited=0
    while pid_alive && (( waited < 30 )); do
      sleep 0.5
      waited=$((waited + 1))
    done
    if pid_alive; then
      kill -9 "$(cat "$PID_FILE")" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
    echo "stopped"
  else
    echo "not running (no live pid file)"
    rm -f "$PID_FILE"
  fi

  local port
  for port in "$APP_PORT" "$CONTEXT_PORT"; do
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "warning: port $port is still bound — these processes were not started by this script's pid file:" >&2
      lsof -nP -iTCP:"$port" -sTCP:LISTEN >&2
    fi
  done
}

cmd_status() {
  if pid_alive; then
    echo "supervisor: running (pid $(cat "$PID_FILE"))"
  else
    echo "supervisor: not running"
  fi
  echo "mastra-app      (:$APP_PORT)  readyz: $(curl -s --max-time 2 "http://127.0.0.1:$APP_PORT/readyz" || echo 'no answer')"
  echo "context-service (:$CONTEXT_PORT) readyz: $(curl -s --max-time 2 "http://127.0.0.1:$CONTEXT_PORT/readyz" || echo 'no answer')"
}

cmd_logs() {
  [[ -f "$LOG_FILE" ]] || { echo "no log yet at ${LOG_FILE#$ROOT/}"; exit 1; }
  tail -f "$LOG_FILE"
}

case "${1:-}" in
  start) shift; cmd_start "$@" ;;
  stop) cmd_stop ;;
  restart) shift; cmd_stop; cmd_start "$@" ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  -h|--help|"") usage ;;
  *) echo "unknown command: $1" >&2; usage 2 ;;
esac
