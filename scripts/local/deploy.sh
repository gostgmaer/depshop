#!/usr/bin/env bash
# Builds every DealMind service from the production Dockerfiles and runs the whole stack
# locally: web (http://localhost:3100), api (http://127.0.0.1:4000), worker, agent,
# PostgreSQL and Redis. Every variable in the env file is passed to the services.
#
#   bash scripts/local/deploy.sh                 build all images, then start or update everything
#   bash scripts/local/deploy.sh --skip-build    start with the images already built
#   bash scripts/local/deploy.sh --only web,api  rebuild and restart only these services
#   bash scripts/local/deploy.sh status | logs [service] | stop
#
# Options: --env-file FILE (default: .env at the repository root).
# Data in the PostgreSQL and Redis volumes is kept; nothing is ever deleted.
# Prints variable NAMES only, never their values.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"

ENV_FILE=".env"
SKIP_BUILD=0
ONLY=""
CMD="up"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --only) ONLY="${2:?--only needs a list, e.g. web,api}"; shift 2 ;;
    up | status | logs | stop) CMD="$1"; shift; break ;;
    -h | --help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done

log() { printf '\033[1;34m[deploy]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[deploy] %s\033[0m\n' "$*" >&2; exit 1; }

COMPOSE_FILE="infrastructure/docker/local/docker-compose.yml"
PROJECT="dealmind-local"
ALL_SERVICES=(migrate api worker agent web)

[[ -f "$ENV_FILE" ]] || die "env file not found: $ENV_FILE (copy .env.example to .env and fill it in)"
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"
export LOCAL_ENV_FILE="$ENV_FILE"

# Reads one value from the env file without executing it (same rules as scripts/deploy/lib.sh).
env_get() {
  local line
  line="$(grep -E "^${1}=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%%[[:space:]]#*}"
  line="${line%"${line##*[![:space:]]}"}"
  line="${line%\"}"; line="${line#\"}"
  line="${line%\'}"; line="${line#\'}"
  printf '%s' "$line"
}

# URLs pointing at this machine must use host.docker.internal from inside a container.
to_docker_host() { printf '%s' "$1" | sed -E 's#^(https?://)(127\.0\.0\.1|localhost)([:/]|$)#\1host.docker.internal\3#'; }
for name in IAM_BASE_URL NOTIFICATION_SERVICE_URL FILE_SERVICE_URL; do
  value="$(env_get "$name")"
  [[ -n "$value" ]] && export "DOCKER_$name=$(to_docker_host "$value")"
done

dc() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" --project-directory . -p "$PROJECT" "$@"; }

ensure_docker() {
  docker info >/dev/null 2>&1 && return 0
  local desktop="/c/Program Files/Docker/Docker/Docker Desktop.exe"
  if [[ -f "$desktop" ]]; then
    log "Docker is not running; starting Docker Desktop"
    "$desktop" >/dev/null 2>&1 &
  else
    die "Docker is not running. Start it and run this again."
  fi
  for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && return 0; sleep 3; done
  die "Docker did not start within 3 minutes"
}

case "$CMD" in
  status) ensure_docker; dc ps; exit 0 ;;
  logs) ensure_docker; dc logs -f --tail=200 "$@"; exit 0 ;;
  stop) ensure_docker; log "stopping (data volumes are kept)"; dc stop; exit 0 ;;
esac

# ---- checks -------------------------------------------------------------------------
ensure_docker
missing=0
for name in POSTGRES_PASSWORD REDIS_PASSWORD SESSION_SECRET TOKEN_ENCRYPTION_KEY \
            INTERNAL_API_TOKEN AGENT_SERVICE_TOKEN AGENT_USER_CONTEXT_SECRET; do
  if [[ -z "$(env_get "$name")" ]]; then log "missing in $(basename "$ENV_FILE"): $name"; missing=1; fi
done
[[ $missing -eq 0 ]] || die "fill in the variables above (see docs/SECRETS.md), then run again"
log "env file: $ENV_FILE ($(grep -cE '^[A-Z_][A-Z0-9_]*=' "$ENV_FILE") variables, all passed to the services)"
dc config --quiet || die "compose configuration is invalid"

# Something other than this stack listening on the published ports would block it.
for port in 3100 4000 25432; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    if ! dc ps --format '{{.Ports}}' 2>/dev/null | grep -q ":$port->"; then
      die "port $port is already in use by another program (e.g. 'next dev' or 'node server.js'); stop it first"
    fi
  fi
done

if [[ -n "$ONLY" ]]; then IFS=',' read -r -a SERVICES <<<"$ONLY"; else SERVICES=("${ALL_SERVICES[@]}"); fi
for s in "${SERVICES[@]}"; do
  [[ " ${ALL_SERVICES[*]} " == *" $s "* ]] || die "unknown service: $s (one of: ${ALL_SERVICES[*]})"
done

# ---- build --------------------------------------------------------------------------
build_one() { # service -> docker build args
  case "$1" in
    migrate | api | worker) echo "-f infrastructure/docker/production/node.Dockerfile --target $1" ;;
    agent) echo "-f infrastructure/docker/production/agent.Dockerfile" ;;
    web) echo "-f infrastructure/docker/production/web.Dockerfile" ;;
  esac
}
if [[ $SKIP_BUILD -eq 0 ]]; then
  for s in "${SERVICES[@]}"; do
    log "building $s"
    ok=0
    for attempt in 1 2 3; do
      # shellcheck disable=SC2046
      if docker build $(build_one "$s") -t "local/dealmind-$s:local" . ; then ok=1; break; fi
      log "build of $s failed (attempt $attempt of 3); retrying"
      sleep 5
    done
    [[ $ok -eq 1 ]] || die "could not build $s"
  done
else
  log "--skip-build: using the images already built"
fi

# ---- run ----------------------------------------------------------------------------
log "starting PostgreSQL and Redis"
dc up -d --wait postgres redis
log "running database migrations"
dc run --rm --no-deps migrate || die "migrations failed (see the output above)"
apps=()
for s in "${SERVICES[@]}"; do [[ "$s" != migrate ]] && apps+=("$s"); done
if [[ ${#apps[@]} -gt 0 ]]; then
  log "starting ${apps[*]}"
  dc up -d --no-deps --force-recreate "${apps[@]}"
fi
# Services not rebuilt this time are started if they are not running yet.
dc up -d --no-deps --no-recreate api worker agent web

# ---- verify -------------------------------------------------------------------------
wait_http() { # name url
  for _ in $(seq 1 60); do
    if [[ "$(curl -s -o /dev/null -w '%{http_code}' "$2")" == "200" ]]; then log "$1 OK ($2)"; return 0; fi
    sleep 2
  done
  log "$1 is NOT responding at $2"; return 1
}
healthy=0
wait_http api http://127.0.0.1:4000/health || healthy=1
wait_http web http://localhost:3100/healthz || healthy=1
wait_http "deals" "http://127.0.0.1:4000/api/v1/deals/policy" || healthy=1
dc ps --format 'table {{.Service}}\t{{.Status}}'

if [[ $healthy -ne 0 ]]; then
  die "some services are not healthy; see: bash scripts/local/deploy.sh logs <service>"
fi
if curl -s http://127.0.0.1:4000/api/v1/setup | grep -q '"required":true'; then
  log "first run: create the admin at http://localhost:3100/setup"
  log "  the one-time token is in the api log: docker logs dealmind-local-api-1 2>&1 | grep setupToken"
fi
log "done. App: http://localhost:3100   API: http://127.0.0.1:4000   API docs: http://127.0.0.1:4000/docs"
