#!/usr/bin/env bash
# Disposable T3/V8 evidence. No published ports, production objects, or image removal.
set +x
set -Eeuo pipefail
umask 077

readonly ABS=paperclip:v2026.1214.0-abs8 H4=paperclip:v2026.1214.0-abs8-h4 OLD=paperclip:v2026.1106.0-abs6-h4
readonly OLD_ID=sha256:fb0d46643241745574637e8468bb9a2a295558056d89c779f186b365c1fbc313
readonly OFFICIAL=ghcr.io/paperclipai/paperclip:2026.1214.0 PG=postgres:17-alpine
readonly PROBE_LABEL=io.paperclip.v8.probe RUN_LABEL=io.paperclip.v8.run
readonly BASE=/home/dcm/respaldos/estudio-upstream-2026-12/paperclip-1214
OUT=${OUT:-$BASE/v8-abs8}
SCRATCH=${SCRATCH:-$BASE/scratch}
readonly OUT
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly HERE
readonly SYSTEM_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORK='' RUN='' LOG_TMP=''

usage() {
  printf '%s\n' 'Usage: bash sondeo-v8.sh {arranque|hijos|aislamiento|cripto|actualiza|clis|fallback|todo|limpia}' \
    'Requires local Docker, jq, OpenSSL, and the local postgres:17-alpine image for points 1–5.' \
    'fallback runs the shipped Pi adapter offline; ABS_ID/H4_ID optionally pin image IDs.' \
    'Runs use only labeled v8- objects. limpia removes labeled leftovers; do not run it alongside a probe.'
}
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
valid_name() { [[ $1 =~ ^v8-[a-z0-9][a-z0-9-]*$ ]]; }
need_name() { valid_name "$1" || fail 'refusing non-v8 object name'; }
# Use the local daemon and an empty CLI config; never discover ambient credentials.
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
local_docker() { command docker --config "${WORK:+$WORK/docker-config}" --host unix:///var/run/docker.sock "$@"; }

cleanup() {
  local scope=$1 subset=${2:-} kind names name rc=0
  local -a filters=(--filter "label=$PROBE_LABEL=1") list remove
  if [[ -n $scope ]]; then
    need_name "$scope"
    filters+=(--filter "label=$RUN_LABEL=$scope")
  fi
  for kind in container network volume; do
    case $kind in
      container) list=(container ls -a --format '{{.Names}}'); remove=(container rm -f);;
      network) list=(network ls --format '{{.Name}}'); remove=(network rm);;
      volume) list=(volume ls --format '{{.Name}}'); remove=(volume rm);;
    esac
    if ! names=$(local_docker "${list[@]}" "${filters[@]}"); then rc=1; continue; fi
    while IFS= read -r name; do
      [[ -n $name ]] || continue
      if ! valid_name "$name" || [[ -n $scope && $name != "$scope-"* ]]; then
        printf 'cleanup: refused unexpected labeled %s name\n' "$kind" >&2
        rc=1
        continue
      fi
      [[ -z $subset || $name == "$subset-"* ]] || continue
      printf 'cleanup: %s %s\n' "$kind" "$name"
      local_docker "${remove[@]}" "$name" >/dev/null || rc=1
    done <<< "$names"
  done
  return "$rc"
}

finish() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM
  if [[ -n $RUN ]] && ! cleanup "$RUN"; then rc=1; fi
  [[ -z $LOG_TMP ]] || rm -f -- "$LOG_TMP" || rc=1
  if [[ -n $WORK ]]; then rm -rf -- "$WORK" || rc=1; fi
  exit "$rc"
}

image_id() { local_docker image inspect --format '{{.Id}}' "$1"; }
pin() {
  local actual
  actual=$(image_id "$1") || fail "missing local image $1"
  printf 'docker image inspect %s: %s\n' "$1" "$actual"
  [[ $actual == "$2" ]] || fail "unexpected image ID for $1"
}
reject_implicit_volumes() {
  [[ $(local_docker image inspect --format '{{json (index .Config "Volumes")}}' "$1") == null ]] ||
    fail 'Paperclip image declares unexpected anonymous volumes'
}

new_volume() {
  local name=$1
  need_name "$name"
  if local_docker volume inspect --format '{{.Name}}' "$name" >/dev/null 2>&1; then fail "volume already exists: $name"; fi
  local_docker volume create --driver local --label "$PROBE_LABEL=1" --label "$RUN_LABEL=$RUN" "$name"
  [[ $(local_docker volume inspect --format '{{index .Labels "io.paperclip.v8.run"}}' "$name") == "$RUN" ]] || fail "volume ownership mismatch: $name"
}

new_db() {
  local prefix=$1 postgres i name
  NET=$prefix-net DB=$prefix-db PV=$prefix-pg DATA=$prefix-data
  for name in "$NET" "$DB" "$PV" "$DATA"; do need_name "$name"; done
  postgres=$(image_id "$PG") || fail "preload $PG on the local daemon"
  printf 'docker image inspect %s: %s\n' "$PG" "$postgres"
  printf 'docker network create --internal %s\n' "$NET"
  local_docker network create --driver bridge --internal --label "$PROBE_LABEL=1" --label "$RUN_LABEL=$RUN" "$NET" >/dev/null
  new_volume "$PV"
  new_volume "$DATA"
  printf 'docker run %s (external PostgreSQL 17, named volume %s)\n' "$DB" "$PV"
  local_docker run -d --pull never --name "$DB" --network "$NET" --log-driver none \
    --label "$PROBE_LABEL=1" --label "$RUN_LABEL=$RUN" --env-file "$WORK/pg.env" \
    --mount "type=volume,source=$PV,target=/var/lib/postgresql/data" "$postgres" >/dev/null
  for ((i=0; i<60; i++)); do
    # TCP avoids reporting the temporary Unix-only postgres init server as ready.
    if local_docker exec "$DB" pg_isready -h 127.0.0.1 -U paperclip -d paperclip >/dev/null 2>&1; then
      printf 'pg_isready (TCP): ready\n'
      return
    fi
    sleep 1
  done
  fail 'PostgreSQL readiness timeout'
}

start_app() {
  local name=$1 image=$2 instrument=${3:-no} prep
  local -a extra=()
  need_name "$name"
  need_name "$NET"
  need_name "$DATA"
  reject_implicit_volumes "$image"
  APP=$name
  COOKIE=
  if [[ $instrument == recorder ]]; then
    prep=$name-recorder
    need_name "$prep"
    printf 'docker run %s (keyless, networkless recorder setup)\n' "$prep"
    local_docker run --pull never --name "$prep" --network none --log-driver none --user 0:0 \
      --label "$PROBE_LABEL=1" --label "$RUN_LABEL=$RUN" --entrypoint /bin/sh \
      --mount "type=volume,source=$DATA,target=/paperclip" \
      --mount "type=bind,source=$HERE,target=/v8-probe,readonly" "$image" /v8-probe/boot.sh
    # In the shipped image there is no .git. This marker triggers startup
    # describe without modifying the server's entrypoint or command.
    extra=(--mount "type=bind,source=$WORK/git-marker,target=/app/.git,readonly" \
      --env "PATH=/paperclip/v8-control/bin:$SYSTEM_PATH:/paperclip/.local/bin")
  fi
  printf 'DATABASE_URL=postgres://paperclip:%s@%s:5432/paperclip\n' "$PG_PASSWORD" "$DB" > "$WORK/db-url.env"
  printf 'docker run %s image=%s network=%s appVolume=%s instrument=%s (image entrypoint/CMD)\n' "$APP" "$image" "$NET" "$DATA" "$instrument"
  local_docker run -d --pull never --name "$APP" --network "$NET" --log-driver none \
    --label "$PROBE_LABEL=1" --label "$RUN_LABEL=$RUN" \
    --env-file "$WORK/app.env" --env-file "$WORK/db-url.env" \
    --mount "type=volume,source=$DATA,target=/paperclip" \
    --mount "type=bind,source=$HERE,target=/v8-probe,readonly" \
    "${extra[@]}" "$image" >/dev/null
  if [[ $instrument != no ]]; then start_watcher; fi
  ready
}

sql() { local_docker exec "$DB" psql -U paperclip -d paperclip -X -qAt -v ON_ERROR_STOP=1 -c "$1"; }
api_raw() {
  printf '%s\n%s' "$COOKIE" "${4:-}" | local_docker exec -i "$APP" /usr/local/bin/node /v8-probe/probe.mjs api "$1" "$2" "$3"
}
api() {
  local status=$1 method=$2 path=$3 selector=$4 result code
  result=$(api_raw "$method" "$path" "$selector" "${5:-}") || fail "HTTP transport $method $path"
  code=$(jq -er '.status' <<< "$result")
  printf '%s %s: HTTP %s (expected %s)\n' "$method" "$path" "$code" "$status" >&2
  [[ $code == "$status" ]] || fail "unexpected HTTP status for $method $path"
  if [[ $selector != none ]]; then jq -er '.value | select(. != "")' <<< "$result"; fi
}
ready() {
  local i result running
  for ((i=0; i<90; i++)); do
    if result=$(api_raw GET /api/health health 2>/dev/null) &&
      jq -e '.status == 200 and .value.status == "ok" and .value.deploymentMode == "authenticated" and .value.authReady != false' <<< "$result" >/dev/null; then
      printf 'GET /api/health: %s\n' "$result"
      return
    fi
    running=$(local_docker container inspect --format '{{.State.Status}}/{{.State.ExitCode}}' "$APP")
    [[ $running == running/* ]] || fail "server stopped before healthy ($running)"
    sleep 2
  done
  fail 'server health timeout'
}

migrations() {
  local count
  count=$(sql 'select count(*) from drizzle.__drizzle_migrations')
  printf 'SELECT count(*) FROM drizzle.__drizzle_migrations: %s (expected %s)\n' "$count" "$1"
  [[ $count == "$1" ]] || fail 'unexpected migration count'
}

board() {
  local action=$1 credentials
  credentials=$(jq -cn --arg password "$BOARD_PASSWORD" '{email:"probe@example.com",password:$password}')
  if [[ $action == new ]]; then
    api 200 POST /api/auth/sign-up/email none "$(jq -c '. + {name:"V1214 Board"}' <<< "$credentials")"
  fi
  COOKIE=$(api 200 POST /api/auth/sign-in/email cookie "$credentials")
  if [[ $action == new ]]; then
    api 200 POST /api/bootstrap/claim none '{}'
    COMPANY=$(api 201 POST /api/companies id '{"name":"V1214 disposable fixture"}')
  fi
}

provider_health() {
  local source
  source=$(api 200 GET "/api/companies/$COMPANY/secret-providers/health" provider)
  printf 'local_encrypted keySource=%s\n' "$source"
  [[ $source == env ]] || fail 'provider keySource is not env'
}

check_keys() { local_docker exec "$APP" /usr/local/bin/node /v8-probe/probe.mjs keys; }

create_secret() {
  local input
  input=$(jq -cn --arg value "$FAKE_VALUE" '{name:"V1214 synthetic",key:"V1214_FAKE_VALUE",provider:"local_encrypted",value:$value}')
  SECRET=$(api 201 POST "/api/companies/$COMPANY/secrets" id "$input")
}

run_agent() {
  local kind=$1 input agent issue row status i
  input=$(jq -cn --arg secret "${SECRET:-}" --arg mode "$kind" --arg path "/paperclip/v8-control/bin:$SYSTEM_PATH:/paperclip/.local/bin" '
    {name:("V1214 " + $mode), adapterType:"process", runner:"legacy", adapterConfig:{command:"sh",args:["/v8-probe/agent.sh",$mode],cwd:"/paperclip",timeoutSec:30,
      env:(if $mode == "children" then {V1214_WITNESS:"fixture",PATH:$path}
           else {V1214_FAKE_VALUE:{type:"secret_ref",secretId:$secret,version:"latest"}} end)},
      runtimeConfig:{heartbeat:{enabled:false}}}')
  agent=$(api 201 POST "/api/companies/$COMPANY/agents" id "$input")
  issue=$(api 201 POST "/api/companies/$COMPANY/issues" id "$(jq -cn --arg agent "$agent" \
    '{title:("V1214 assignment " + $agent),description:"Disposable probe",status:"todo",assigneeAgentId:$agent}')")
  for ((i=0; i<90; i++)); do
    row=$(sql "select id || '|' || status from heartbeat_runs where agent_id='$agent' and context_snapshot->>'issueId'='$issue' order by created_at desc limit 1")
    IFS='|' read -r HEARTBEAT status <<< "$row"
    case $status in
      succeeded) break;;
      failed|cancelled|timed_out) fail "issue-scoped process run $status";;
    esac
    sleep 1
  done
  [[ $status == succeeded && $HEARTBEAT =~ ^[a-f0-9-]{36}$ ]] || fail 'issue-scoped process run not observed'
  AGENT_RESULT=$(local_docker exec "$APP" /usr/local/bin/node -e \
    'process.stdout.write(require("node:fs").readFileSync("/paperclip/v8-control/agent-" + process.argv[1] + ".json", "utf8"))' "$HEARTBEAT")
  printf 'heartbeat %s %s: %s\n' "$HEARTBEAT" "$status" "$AGENT_RESULT"
}

start_witness() {
  # This control is not a server child. Only the fake auth witness and a fixed PATH.
  # shellcheck disable=SC2016
  local_docker exec "$APP" sh -c 'exec env -i PATH="$1" BETTER_AUTH_SECRET="$BETTER_AUTH_SECRET" gosu node /usr/local/bin/node /v8-probe/probe.mjs control' sh "$SYSTEM_PATH"
}

start_watcher() {
  local record i
  printf 'docker exec -d %s: detached uid-1000 watcher, empty env; discovers the PID after server exec\n' "$APP"
  local_docker exec -d "$APP" env -i PATH="$SYSTEM_PATH" gosu node /usr/bin/env -i \
    /usr/local/bin/node /v8-probe/probe.mjs watch
  for ((i=0; i<150; i++)); do
    if record=$(local_docker exec "$APP" /bin/cat /paperclip/v8-control/ready 2>/dev/null) &&
      WATCH_PID=$(jq -er '.serverPid | select(type == "number" and . > 1)' <<< "$record"); then
      printf 'watcher ready: %s\n' "$record"
      return
    fi
    sleep 0.2
  done
  fail 'watcher never discovered the server PID'
}

watch_summary() {
  local record i
  local_docker exec "$APP" touch /paperclip/v8-control/stop
  for ((i=0; i<30; i++)); do
    if record=$(local_docker exec "$APP" /bin/cat /paperclip/v8-control/watch.json 2>/dev/null) && jq -e . <<< "$record" >/dev/null; then
      printf 'uid-1000 watcher: %s\n' "$record"
      printf 'uid-1000 watcher key-hit samples (argv allowlisted; no env values):\n'
      local_docker exec "$APP" /bin/cat /paperclip/v8-control/key-hits.ndjson
      WATCH=$record
      return
    fi
    sleep 0.2
  done
  fail 'watcher summary missing'
}

check_watch() {
  jq -e '.uid == 1000 and .initialEnvCount == 0 and .stopped and .sweeps > 0 and .control > 0 and .readable > 0' <<< "$WATCH" >/dev/null ||
    fail 'watcher did not complete with positive control and readable descendants'
}

point_arranque() {
  local variant image
  for variant in abs h4; do
    image=$ABS_ID; [[ $variant != h4 ]] || image=$H4_ID
    new_db "$SCOPE-$variant"
    start_app "$SCOPE-$variant-app" "$image"
    migrations 519
    board new
    provider_health
  done
}

point_hijos() {
  local variant image gitlog
  for variant in abs h4; do
    image=$ABS_ID; [[ $variant != h4 ]] || image=$H4_ID
    new_db "$SCOPE-$variant"
    start_app "$SCOPE-$variant-app" "$image" recorder
    start_witness
    board new
    run_agent children
    watch_summary
    gitlog=$(local_docker exec "$APP" /usr/local/bin/node -e \
      'process.stdout.write(require("node:fs").readFileSync("/paperclip/v8-control/git.log", "utf8"))')
    printf 'git recorder (verb parent key-bits auth-bit witness-bit):\n%s\n' "$gitlog"
    jq -e '.shell.keys == 0 and .agent.keys == 0 and .worker.keys == 0 and
      .shell.witness == 1 and .agent.witness == 1 and .worker.witness == 1 and
      .git == "ok" and (.codex == "ok" or .codex == "not-reachable")' <<< "$AGENT_RESULT" >/dev/null
    awk '$3 != "00" { leak=1 } $1 == "describe" && $2 == "server" && $4 == "01" { startup++ } \
         $1 == "--version" && $5 == "01" { agent++ } END { exit !(NR && startup && agent && !leak) }' <<< "$gitlog"
    check_watch
    if [[ $variant == h4 ]]; then
      jq -e '.execKeys == 0' <<< "$WATCH" >/dev/null || fail 'H4 watcher saw key-bearing exec samples'
    else
      jq -r '"abs8 watcher residual (informational): forkKeys=\(.forkKeys) execKeys=\(.execKeys)"' <<< "$WATCH"
    fi
  done
}

point_aislamiento() {
  new_db "$SCOPE-h4"
  start_app "$SCOPE-h4-app" "$H4_ID" watch
  start_witness
  [[ $WATCH_PID =~ ^[1-9][0-9]*$ ]] || fail 'invalid server PID'
  printf 'uid-1000 permissions probe: server pid=%s\n' "$WATCH_PID"
  local_docker exec "$APP" env -i PATH="$SYSTEM_PATH" gosu node /usr/local/bin/node /v8-probe/probe.mjs permissions "$WATCH_PID" "$SCOPE-write"
  board new
  run_agent children
  watch_summary
  check_watch
  jq -e '.forkKeys == 0 and .execKeys == 0' <<< "$WATCH" >/dev/null || fail 'H4 watcher saw key-bearing fork/exec samples'
  printf 'fork→exec: zero observed key-bearing samples after server exec (sampling, not an exhaustive trace)\n'
}

verify_secret() {
  [[ $(jq -er '.sha16' <<< "$AGENT_RESULT") == "$FAKE_SHA" ]] || fail 'decrypted fixture hash changed'
  printf 'decrypted fixture sha16=%s\n' "$FAKE_SHA"
}

sign_fixture() {
  run_agent sign
  verify_secret
  jq -e '.signHttp == 201' <<< "$AGENT_RESULT" >/dev/null
  DECISION=$(sql "select id from decisions where origin_run_id='$HEARTBEAT' and status='open' and length(signed_spec)>0")
  [[ $DECISION =~ ^[a-f0-9-]{36}$ ]] || fail 'one signed, open decision was not stored'
  printf 'signed fixture id=%s\n' "$DECISION"
}

decide() {
  local value
  value=$(api "$2" POST "/api/decisions/$1/decide" decision '{"optionId":"ok"}')
  printf 'decision verification: %s\n' "$value"
  [[ $value == "$3" ]] || fail 'unexpected decision verification result'
}

point_cripto() {
  local variant image pending bad
  for variant in abs h4; do
    image=$ABS_ID; [[ $variant != h4 ]] || image=$H4_ID
    new_db "$SCOPE-$variant"
    start_app "$SCOPE-$variant-app" "$image"
    board new
    create_secret
    sign_fixture
    decide "$DECISION" 200 decided
    sign_fixture; pending=$DECISION
    sign_fixture; bad=$DECISION
    check_keys
    printf 'docker restart %s\n' "$APP"
    local_docker restart -t 25 "$APP" >/dev/null
    COOKIE=
    ready
    board existing
    provider_health
    run_agent read
    verify_secret
    decide "$pending" 200 decided
    # Negative correctness control: corrupt only this disposable fixture row.
    printf 'UPDATE decisions: replace synthetic signature with an invalid marker\n'
    sql "update decisions set signed_spec='v1214-invalid-signature' where id='$bad' and status='open'"
    decide "$bad" 403 invalid-signature
    [[ $(sql "select status from decisions where id='$bad'") == open ]] || fail 'rejected decision changed state'
    check_keys
  done
}

point_actualiza() {
  local old_decision db_identity volume_identity
  new_db "$SCOPE-upgrade"
  db_identity=$(local_docker container inspect --format '{{.Id}}' "$DB")
  volume_identity=$(local_docker volume inspect --format '{{.Name}}/{{.CreatedAt}}' "$DATA")
  start_app "$SCOPE-old" "$OLD_ID"
  migrations 373
  board new
  provider_health
  create_secret
  sign_fixture; old_decision=$DECISION
  check_keys
  printf 'docker stop %s; reuse DB=%s appVolume=%s\n' "$APP" "$db_identity" "$volume_identity"
  local_docker stop -t 30 "$APP" >/dev/null
  start_app "$SCOPE-new" "$H4_ID"
  [[ $(local_docker container inspect --format '{{.Id}}' "$DB") == "$db_identity" ]]
  [[ $(local_docker volume inspect --format '{{.Name}}/{{.CreatedAt}}' "$DATA") == "$volume_identity" ]]
  migrations 519
  board existing
  provider_health
  run_agent read
  verify_secret
  decide "$old_decision" 200 decided
  check_keys
}

cli_inventory() {
  local name=$1 image=$2
  need_name "$name"
  reject_implicit_volumes "$image"
  printf 'docker run --network none %s: node --version; npm ls -g --depth=0\n' "$name" >&2
  local_docker run --pull never --name "$name" --network none --log-driver none --entrypoint /bin/sh \
    --label "$PROBE_LABEL=1" --label "$RUN_LABEL=$RUN" "$image" -ec \
    'node --version; npm ls -g --depth=0 >&2; npm ls -g --depth=0 --json'
}

list_public_tags() {
  local token next page body headers=$WORK/ghcr-headers endpoint
  local -a anonymous=(curl -q --proxy '' --proto '=https' --connect-timeout 8 --max-time 25 -fsS)
  printf 'GHCR anonymous tag lookup: ghcr.io/v2/paperclipai/paperclip/tags/list\n'
  if ! command -v curl >/dev/null; then printf 'GHCR lookup unavailable: curl not installed\n'; return 1; fi
  if ! body=$("${anonymous[@]}" 'https://ghcr.io/token?service=ghcr.io&scope=repository:paperclipai/paperclip:pull') ||
    ! token=$(jq -er '(.token // .access_token) | strings | select(test("^[A-Za-z0-9._+/=-]+$"))' <<< "$body"); then
    printf 'GHCR lookup failed: no anonymous pull token\n'
    return 1
  fi
  endpoint='https://ghcr.io/v2/paperclipai/paperclip/tags/list?n=100'
  for ((page=1; page<=10; page++)); do
    if ! body=$(printf 'Authorization: Bearer %s\n' "$token" |
      "${anonymous[@]}" --header @- --dump-header "$headers" "$endpoint"); then
      printf 'GHCR lookup failed: tags page %s unavailable\n' "$page"
      return 1
    fi
    printf 'GHCR tags (page %s):\n' "$page"
    if ! jq -er '
      select(.name == "paperclipai/paperclip" and (.tags == null or (.tags | type) == "array")) |
      if (.tags | length) == 0 then "(no tags)" else .tags[] | select(test("^[A-Za-z0-9_.-]+$")) end' <<< "$body"; then
      printf 'GHCR lookup failed: unrecognized tags response\n'
      return 1
    fi
    next=$(awk 'tolower($1) == "link:" && /rel="?next"?/ { sub(/^[^<]*</,""); sub(/>.*/,""); print; exit }' "$headers")
    case $next in
      '') return 0;;
      /v2/paperclipai/paperclip/tags/list\?*) endpoint=https://ghcr.io$next;;
      https://ghcr.io/v2/paperclipai/paperclip/tags/list\?*) endpoint=$next;;
      *) printf 'GHCR lookup stopped: unexpected pagination link\n'; return 1;;
    esac
  done
  printf 'GHCR lookup stopped at 10 pages; list is incomplete\n'
}

point_clis() {
  local official upstream fork upstream_node fork_node package expected found reference mismatch=0
  if official=$(image_id "$OFFICIAL" 2>/dev/null); then
    # Explicitly avoid retagging an existing image if the registry tag moved.
    printf 'Official tag already present; using the local image without repulling (preserves the tag): %s\n' "$official"
  else
    printf 'docker pull %s (public, empty Docker CLI config)\n' "$OFFICIAL"
    if ! local_docker pull "$OFFICIAL"; then
      list_public_tags || printf 'Could not complete the anonymous GHCR tag lookup\n'
      fail "cannot pull $OFFICIAL; no substitute image used"
    fi
    official=$(image_id "$OFFICIAL")
  fi
  printf 'Official image ID: %s\n' "$official"
  upstream=$(cli_inventory "$SCOPE-official" "$official")
  fork=$(cli_inventory "$SCOPE-abs" "$ABS_ID")
  upstream_node=${upstream%%$'\n'*}; fork_node=${fork%%$'\n'*}
  [[ $upstream_node =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $fork_node =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'unrecognized node --version output'
  printf 'Node official=%s abs8=%s\n' "$upstream_node" "$fork_node"
  upstream=${upstream#*$'\n'}; fork=${fork#*$'\n'}
  while IFS=' ' read -r package expected; do
    found=$(jq -r --arg name "$package" '.dependencies[$name].version // "missing"' <<< "$fork")
    reference=$(jq -r --arg name "$package" '.dependencies[$name].version // "missing"' <<< "$upstream")
    printf '%s official=%s abs8=%s expected=%s\n' "$package" "$reference" "$found" "$expected"
    [[ $found == "$expected" ]] || mismatch=1
  done <<'PINS'
@anthropic-ai/claude-code 2.1.346
@openai/codex 0.177.4
opencode-ai 1.19.6
@google/gemini-cli 0.73.0
@moonshot-ai/kimi-code 2.10.0
PINS
  [[ $mismatch == 0 ]] || fail 'one or more abs8 CLI pins differ'
}

point_fallback() {
  local name=$SCOPE-h4
  need_name "$name"
  reject_implicit_volumes "$H4_ID"
  printf 'docker run %s (abs8-h4, network none, read-only image, disposable tmpfs)\n' "$name"
  local_docker run --pull never --name "$name" --network none --log-driver none \
    --label "$PROBE_LABEL=1" --label "$RUN_LABEL=$RUN" --entrypoint /usr/bin/env \
    --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,source=$HERE,target=/v8-probe,readonly" \
    --tmpfs /v8-scratch:rw,exec,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000 \
    "$H4_ID" -i "PATH=$SYSTEM_PATH" HOME=/v8-scratch TMPDIR=/v8-scratch TSX_DISABLE_CACHE=1 \
    /usr/local/bin/node /v8-probe/fallback.mjs
}

run_point() {
  local number=$1 step=$2 rc verdict reason
  SCOPE=$RUN-p$number
  LOG_TMP=$(mktemp -- "$OUT/.v8-$number.XXXXXXXX")
  # The subshell runs as a standalone command, not the condition of an if:
  # errexit must stay active at every check inside the point.
  set +e
  (
    set -Eeuo pipefail
    trap 'printf "check failed at script line %s (exit %s)\n" "$LINENO" "$?" >&2' ERR
    printf 'Point %s %s run %s\nmaster length=%s sha16=%s; signing length=%s sha16=%s\n' \
      "$number" "$step" "$RUN" "$MASTER_LEN" "$MASTER_SHA" "$SIGN_LEN" "$SIGN_SHA"
    if [[ $step != fallback ]]; then pin "$ABS" "$ABS_ID"; fi
    pin "$H4" "$H4_ID"
    if [[ $step == actualiza ]]; then pin "$OLD" "$OLD_ID"; fi
    "point_$step"
  ) >> "$LOG_TMP" 2>&1
  rc=$?
  set -e
  if ! cleanup "$RUN" "$SCOPE" >> "$LOG_TMP" 2>&1; then rc=1; fi
  if ((rc == 0)); then verdict=PASS; reason="$step checks passed"
  else verdict=FAIL; reason="$step check failed (exit $rc; see evidence)"; fi
  printf 'PUNTO %s: %s %s\n' "$number" "$verdict" "$reason" | tee -a "$LOG_TMP"
  mv -fT -- "$LOG_TMP" "$OUT/$number-$step.txt"
  LOG_TMP=
  POINT_RC=$rc
}

main() {
  [[ $# == 1 ]] || { usage >&2; exit 2; }
  local requested=$1 i rc=0 arg
  local -a points=(arranque hijos aislamiento cripto actualiza clis fallback)
  case $requested in
    -h|--help) usage; return;;
    arranque|hijos|aislamiento|cripto|actualiza|clis|fallback|todo|limpia) ;;
    *) usage >&2; exit 2;;
  esac
  # Bind-mount argument delimiters are not accepted in host paths.
  for arg in "$HERE" "$SCRATCH" "$OUT"; do
    [[ $arg == /* && $arg != *','* && $arg != *$'\n'* && $arg != */../* && $arg != */.. ]] || fail 'paths must be absolute without commas, line breaks or parent traversals'
    case "${arg%/}/" in
      /tmp/*|/var/tmp/*|*/secrets/*) fail 'use explicit non-secret disk paths outside /tmp and /var/tmp';;
    esac
  done
  local scratch_path
  scratch_path=$(realpath -m -- "$SCRATCH")
  [[ $scratch_path == /home/dcm/respaldos/* && $scratch_path != *','* && $scratch_path != *$'\n'* && ${scratch_path%/}/ != */secrets/* ]] ||
    fail 'SCRATCH must resolve to a non-secret path under /home/dcm/respaldos without commas or line breaks'
  SCRATCH=$scratch_path
  readonly SCRATCH
  mkdir -p -- "$SCRATCH"
  WORK=$(mktemp -d -- "$SCRATCH/v8-XXXXXXXXXXXX")
  trap finish EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir -- "$WORK/docker-config"
  if [[ $requested == limpia ]]; then cleanup ''; return; fi
  for arg in docker jq openssl sha256sum; do command -v "$arg" >/dev/null || fail "missing executable $arg"; done
  if [[ $requested != fallback && -z ${ABS_ID:-} ]]; then
    ABS_ID=$(image_id "$ABS") || fail "missing local image $ABS"
  fi
  H4_ID=${H4_ID:-$(image_id "$H4")} || fail "missing local image $H4"
  readonly ABS_ID H4_ID
  mkdir -p -- "$OUT"
  mkdir -- "$WORK/git-marker"
  # Accessible to uid 1000 in the container; this exposes only the empty marker.
  chmod 755 -- "$WORK/git-marker"
  RUN=${WORK##*/}; RUN=${RUN,,}
  need_name "$RUN"
  local master signing auth
  PG_PASSWORD=$(openssl rand -hex 24)
  BOARD_PASSWORD=$(openssl rand -hex 24)
  FAKE_VALUE=$(openssl rand -hex 32)
  master=$(openssl rand -base64 32)
  signing=$(openssl rand -base64 32)
  auth=$(openssl rand -hex 32)
  MASTER_LEN=${#master}; SIGN_LEN=${#signing}
  MASTER_SHA=$(sha16 "$master"); SIGN_SHA=$(sha16 "$signing"); FAKE_SHA=$(sha16 "$FAKE_VALUE")
  printf 'POSTGRES_USER=paperclip\nPOSTGRES_DB=paperclip\nPOSTGRES_PASSWORD=%s\n' "$PG_PASSWORD" > "$WORK/pg.env"
  printf 'PAPERCLIP_SECRETS_MASTER_KEY=%s\nPAPERCLIP_DECISION_SIGNING_SECRET=%s\nBETTER_AUTH_SECRET=%s\n' \
    "$master" "$signing" "$auth" > "$WORK/app.env"
  printf '%s\n' 'HOST=127.0.0.1' 'PORT=3100' 'PAPERCLIP_BIND=loopback' 'PAPERCLIP_DEPLOYMENT_MODE=authenticated' \
    'PAPERCLIP_DEPLOYMENT_EXPOSURE=private' 'PAPERCLIP_AUTH_BASE_URL_MODE=explicit' \
    'PAPERCLIP_AUTH_PUBLIC_BASE_URL=http://127.0.0.1:3100' 'PAPERCLIP_AUTH_DISABLE_SIGN_UP=false' \
    'PAPERCLIP_AUTH_RATE_LIMIT_ENABLED=false' 'PAPERCLIP_MIGRATION_AUTO_APPLY=true' 'PAPERCLIP_DB_BACKUP_ENABLED=false' \
    'PAPERCLIP_HOME=/paperclip' 'PAPERCLIP_INSTANCE_ID=default' 'V1214_WITNESS=fixture' >> "$WORK/app.env"
  for i in "${!points[@]}"; do
    arg=${points[i]}
    if [[ $requested == todo || $requested == "$arg" ]]; then
      run_point "$((i+1))" "$arg"
      if ((POINT_RC != 0)); then rc=1; fi
    fi
  done
  return "$rc"
}

sha16() { local sum; sum=$(printf '%s' "$1" | sha256sum); printf '%s' "${sum:0:16}"; }
main "$@"
