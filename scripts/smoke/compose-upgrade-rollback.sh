#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(git rev-parse --show-toplevel)"
base_sha="${BASE_SHA:-c2a4c0c838e9717297da5d54cafc1e9719753412}"
candidate_sha="${CANDIDATE_SHA:-$(git rev-parse HEAD)}"
project="moonlight-gate-${GITHUB_RUN_ID:-local}-$(date +%s)-$$"
proxy_port="${GATEWAY_PROXY_HOST_PORT:-18787}"
admin_port="${GATEWAY_ADMIN_HOST_PORT:-18789}"
pg_port="${PG_HOST_PORT:-15432}"
evidence_file="${GATE_EVIDENCE_FILE:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/moonlight-compose-gate-${project}.json}"
compose_file="$repo_root/docker/compose/upgrade-acceptance.yml"
scratch="$(mktemp -d)"
backup_file="$scratch/pre-upgrade.dump"
base_context="$scratch/base"
candidate_context="$scratch/candidate"
assertions=()

record() {
  assertions+=("$1")
  printf '[compose-upgrade-gate] %s\n' "$1"
}

cleanup() {
  local status=$?
  if [[ -n "${compose_project_started:-}" ]]; then
    if [[ "$status" -ne 0 ]]; then
      docker compose --project-name "$project" -f "$compose_file" logs --no-color --tail=150 >&2 || true
      docker compose --project-name "$project" -f "$compose_file" down --remove-orphans || true
    else
      docker compose --project-name "$project" -f "$compose_file" down --volumes --remove-orphans || true
    fi
  fi
  mkdir -p "$(dirname "$evidence_file")"
  node - "$evidence_file" "$base_sha" "$candidate_sha" "$project" "$proxy_port" "$admin_port" "$pg_port" "$status" "${assertions[@]}" <<'NODE'
const fs = require('node:fs');
const [file, baseSha, candidateSha, project, proxyPort, adminPort, pgPort, exitCode, ...assertions] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({
  baseSha,
  candidateSha,
  composeProject: project,
  ports: { proxy: Number(proxyPort), admin: Number(adminPort), postgres: Number(pgPort) },
  exitCode: Number(exitCode),
  assertions,
  completedAt: new Date().toISOString(),
}, null, 2) + '\n', { mode: 0o600 });
NODE
  rm -rf "$scratch"
  exit "$status"
}
trap cleanup EXIT

[[ "$base_sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'BASE_SHA must be a full commit SHA' >&2; exit 2; }
[[ "$candidate_sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'CANDIDATE_SHA must be a full commit SHA' >&2; exit 2; }
git -C "$repo_root" merge-base --is-ancestor "$base_sha" "$candidate_sha"
command -v docker >/dev/null
docker compose version >/dev/null
mkdir -p "$base_context" "$candidate_context"
git -C "$repo_root" archive "$base_sha" | tar -x -C "$base_context"
git -C "$repo_root" archive "$candidate_sha" | tar -x -C "$candidate_context"

build_images() {
  local ref="$1" context="$2" suffix="$3"
  docker build -f "$context/Dockerfile.proxy" -t "moonlight-proxy:$suffix" "$context"
  docker build -f "$context/Dockerfile.admin" -t "moonlight-admin:$suffix" "$context"
  docker build -f "$context/Dockerfile.migrate" -t "moonlight-migrate:$suffix" "$context"
  local image_ids
  image_ids="$(docker image inspect --format '{{.Id}}' "moonlight-proxy:$suffix" "moonlight-admin:$suffix" "moonlight-migrate:$suffix" | paste -sd, -)"
  record "built $suffix images from $ref ($image_ids)"
}
build_images "$base_sha" "$base_context" "${base_sha:0:12}"
build_images "$candidate_sha" "$candidate_context" "${candidate_sha:0:12}"
docker build -f "$repo_root/Dockerfile.smoke-upstream" -t "moonlight-smoke-upstream:${candidate_sha:0:12}" "$repo_root"

export COMPOSE_PROJECT_NAME="$project"
export GATEWAY_PROXY_HOST_PORT="$proxy_port" GATEWAY_ADMIN_HOST_PORT="$admin_port" PG_HOST_PORT="$pg_port"
export MOCK_IMAGE="moonlight-smoke-upstream:${candidate_sha:0:12}"
export PROXY_IMAGE="moonlight-proxy:${base_sha:0:12}" ADMIN_IMAGE="moonlight-admin:${base_sha:0:12}" MIGRATE_IMAGE="moonlight-migrate:${base_sha:0:12}"
compose_project_started=1
docker compose --project-name "$project" -f "$compose_file" up -d --wait postgres mock-upstream
docker compose --project-name "$project" -f "$compose_file" --profile migrate run --rm migrate
docker compose --project-name "$project" -f "$compose_file" up -d --wait gateway-proxy gateway-admin
export GATEWAY_BASE_URL="http://127.0.0.1:$proxy_port" GATEWAY_MASTER_URL="http://127.0.0.1:$admin_port"
export GATEWAY_SMOKE_STRICT=1 GATEWAY_SMOKE_SKIP_ADMIN=0 GATEWAY_SMOKE_SKIP_WRITES=0
export GATEWAY_MASTER_KEY=sk-dev-admin-key DATABASE_DRIVER=postgres
run_service_smokes() {
  npm run test:gateway:node-smoke
  export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:$pg_port/${DATABASE_NAME:-octafuse}"
  npm run test:gateway:sql-storage-smoke
  local proxy_result
  proxy_result="$(npm run --silent test:compose:proxy-billing)"
  record "$proxy_result"
  local proxy_request_id
  proxy_request_id="${proxy_result#*proxy_request_id=}"
  proxy_request_id="${proxy_request_id%% *}"
  [[ "$proxy_request_id" =~ ^[0-9a-f-]{36}$ ]]
  unset DATABASE_URL
  assert_proxy_history "${DATABASE_NAME:-octafuse}" "$proxy_request_id"
  LAST_PROXY_REQUEST_ID="$proxy_request_id"
}
count_audit_rows() {
  docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d "$1" -Atc \
    'SELECT count(*) FROM octafuse_gateway.moonlight_admin_audit_logs' 2>/dev/null
}
assert_history_fixture() {
  local database="$1" found
  found="$(docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d "$database" -Atc \
    "SELECT count(*) FROM octafuse_gateway.api_key_request_logs l JOIN octafuse_gateway.moonlight_settlements s ON s.request_id=l.id WHERE l.id='compose-gate-history' AND l.status='success' AND l.charged_cost=0.80 AND s.user_charge=0.80 AND s.upstream_cost=0.30" 2>/dev/null)"
  [[ "$found" == 1 ]]
}
assert_proxy_history() {
  local database="$1" request_id="$2" found
  found="$(docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d "$database" -Atc \
    "SELECT count(*) FROM octafuse_gateway.api_key_request_logs l JOIN octafuse_gateway.moonlight_settlements s ON s.request_id=l.id WHERE l.id='$request_id' AND l.status='success' AND l.upstream_attempt_count=1 AND l.charged_cost=0.8 AND s.user_charge=0.8 AND s.upstream_cost=0.3" 2>/dev/null)"
  [[ "$found" == 1 ]]
  local has_supplier_ledger
  has_supplier_ledger="$(docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d "$database" -Atc \
    "SELECT to_regclass('octafuse_gateway.moonlight_supplier_ledger') IS NOT NULL" 2>/dev/null)"
  if [[ "$has_supplier_ledger" == t ]]; then
    local usage_rows
    usage_rows="$(docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d "$database" -Atc \
      "SELECT count(*) FROM octafuse_gateway.moonlight_supplier_ledger WHERE request_id='$request_id' AND kind='usage'" 2>/dev/null)"
    [[ "$usage_rows" == 1 ]]
  fi
}
run_service_smokes
baseline_proxy_request_id="$LAST_PROXY_REQUEST_ID"
record 'baseline admin API and synthetic writes passed'
pre_upgrade_audit_count="$(count_audit_rows octafuse)"
[[ "$pre_upgrade_audit_count" =~ ^[0-9]+$ ]]
docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d octafuse -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO octafuse_gateway.users (id, email, budget_max, budget_spent)
VALUES ('compose-gate-history-user', 'compose-gate-history@example.test', 10, 0.8)
ON CONFLICT (id) DO NOTHING;
INSERT INTO octafuse_gateway.api_key_request_logs (id, user_id, user_email, model_id, provider_model_name, charged_cost, output_tokens, status)
VALUES ('compose-gate-history', 'compose-gate-history-user', 'compose-gate-history@example.test', 'synthetic-model', 'synthetic-upstream', 0.80, 4, 'success')
ON CONFLICT (id) DO NOTHING;
INSERT INTO octafuse_gateway.moonlight_settlements (request_id, user_id, upstream_cost, user_charge, currency, calculation_snapshot)
VALUES ('compose-gate-history', 'compose-gate-history-user', 0.30, 0.80, 'USD', '{"status":"success","fixture":"compose-upgrade-gate"}')
ON CONFLICT (request_id) DO NOTHING;
SQL
assert_history_fixture octafuse
record 'synthetic request log and billing settlement seeded before upgrade'
docker compose --project-name "$project" -f "$compose_file" exec -T postgres pg_dump -U postgres -d octafuse -Fc --no-owner > "$backup_file"
docker compose --project-name "$project" -f "$compose_file" stop gateway-proxy gateway-admin
export PROXY_IMAGE="moonlight-proxy:${candidate_sha:0:12}" ADMIN_IMAGE="moonlight-admin:${candidate_sha:0:12}" MIGRATE_IMAGE="moonlight-migrate:${candidate_sha:0:12}"
docker compose --project-name "$project" -f "$compose_file" --profile migrate run --rm migrate
export DATABASE_NAME=octafuse
docker compose --project-name "$project" -f "$compose_file" up -d --wait gateway-proxy gateway-admin
run_service_smokes
candidate_proxy_request_id="$LAST_PROXY_REQUEST_ID"
assert_proxy_history octafuse "$baseline_proxy_request_id"
post_upgrade_audit_count="$(count_audit_rows octafuse)"
[[ "$post_upgrade_audit_count" -ge "$pre_upgrade_audit_count" ]]
assert_history_fixture octafuse
record "candidate migration preserved audit history ($pre_upgrade_audit_count -> $post_upgrade_audit_count)"

# Restore the pre-upgrade database into a separate database using PostgreSQL's own tools.
docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE octafuse_restored'
docker compose --project-name "$project" -f "$compose_file" exec -T postgres pg_restore -U postgres -d octafuse_restored --single-transaction --exit-on-error < "$backup_file"
DATABASE_NAME=octafuse_restored docker compose --project-name "$project" -f "$compose_file" --profile migrate run --rm migrate
restored_audit_count="$(count_audit_rows octafuse_restored)"
[[ "$restored_audit_count" -eq "$pre_upgrade_audit_count" ]]
assert_history_fixture octafuse_restored
assert_proxy_history octafuse_restored "$baseline_proxy_request_id"
record 'pre-upgrade backup restored and migrated in an isolated alternate database'

docker compose --project-name "$project" -f "$compose_file" exec -T postgres psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE octafuse_rollback'
docker compose --project-name "$project" -f "$compose_file" exec -T postgres pg_restore -U postgres -d octafuse_rollback --single-transaction --exit-on-error < "$backup_file"
assert_history_fixture octafuse_rollback
record 'separate pristine pre-upgrade backup reserved for old-image rollback'

# Candidate app images must serve the restored database.
docker compose --project-name "$project" -f "$compose_file" stop gateway-proxy gateway-admin
export DATABASE_NAME=octafuse_restored
docker compose --project-name "$project" -f "$compose_file" up -d --wait gateway-proxy gateway-admin
run_service_smokes
assert_history_fixture octafuse_restored
assert_proxy_history octafuse_restored "$baseline_proxy_request_id"
record 'candidate Admin and Proxy passed against alternate restored database'

# Roll back the application images while keeping the upgraded database.
docker compose --project-name "$project" -f "$compose_file" stop gateway-proxy gateway-admin
export PROXY_IMAGE="moonlight-proxy:${base_sha:0:12}" ADMIN_IMAGE="moonlight-admin:${base_sha:0:12}" MIGRATE_IMAGE="moonlight-migrate:${base_sha:0:12}"
export DATABASE_NAME=octafuse
docker compose --project-name "$project" -f "$compose_file" up -d --wait gateway-proxy gateway-admin
run_service_smokes
assert_proxy_history octafuse "$baseline_proxy_request_id"
assert_proxy_history octafuse "$candidate_proxy_request_id"
record 'baseline app images passed against upgraded database'

# Roll back with the pre-upgrade backup and baseline images.
docker compose --project-name "$project" -f "$compose_file" stop gateway-proxy gateway-admin
export DATABASE_NAME=octafuse_rollback
docker compose --project-name "$project" -f "$compose_file" up -d --wait gateway-proxy gateway-admin
run_service_smokes
assert_history_fixture octafuse_rollback
assert_proxy_history octafuse_rollback "$baseline_proxy_request_id"
record 'baseline app images passed against restored pre-upgrade database'
