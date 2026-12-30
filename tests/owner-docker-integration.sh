#!/usr/bin/env bash
set -Eeuo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${VEGA_TEST_OWNER_DOCKER:-}" == 1 ]] ||
  { echo "Owner Docker integration requires an explicitly enabled disposable hosted CI runner" >&2; exit 1; }
prefix="vegaci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
[[ "$prefix" =~ ^vegaci-[0-9]+-[0-9]+$ ]]
manager="$prefix-manager"; app="$prefix-app"
data="$prefix-data"; workspace="$prefix-workspace"; control="$prefix-control"
worker_image="$prefix-worker:local"; manager_image="$prefix-manager:local"; app_image="$prefix-app:local"
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ $rc != 0 ]]; then
    docker logs --tail 100 "$manager" || true
    if docker container inspect "$app" >/dev/null 2>&1; then docker logs --tail 100 "$app" || true; fi
    # Report only disposable worker states owned by this fixture, never dump
    # environment variables, profile files or the shared control volume.
    while read -r id; do
      [[ -z "$id" ]] || docker inspect --format 'fixture worker {{.Name}} state={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$id" || true
    done < <(docker ps -aq --filter "label=io.vega.owner-deployment=$prefix" --filter "label=io.vega.owner-protocol=1")
  fi
  docker rm -f "$app" >/dev/null 2>&1 || true
  docker rm -f "$manager" >/dev/null 2>&1 || true
  while read -r id; do
    [[ -z "$id" ]] || docker rm -f "$id" >/dev/null 2>&1 || true
  done < <(docker ps -aq --filter "label=io.vega.owner-deployment=$prefix" --filter "label=io.vega.owner-protocol=1")
  docker volume rm "$data" "$workspace" "$control" >/dev/null 2>&1 || true
  exit "$rc"
}
# Refuse collisions; never reuse, delete or inspect a nonfixture volume.
for v in "$data" "$workspace" "$control"; do
  if docker volume inspect "$v" >/dev/null 2>&1; then echo "Fixture volume collision" >&2; exit 1; fi
done
if docker container inspect "$manager" >/dev/null 2>&1 || docker container inspect "$app" >/dev/null 2>&1; then echo "Fixture manager collision" >&2; exit 1; fi
trap cleanup EXIT
docker volume create "$data" >/dev/null
docker volume create "$workspace" >/dev/null
docker volume create "$control" >/dev/null
# Exercise the real Docker context matcher with harmless stand-ins only.
# Fail before the expensive image builds if validation code is excluded or any
# of the original credential-file exclusions are widened.
(
  probe=$(mktemp -d "${RUNNER_TEMP}/vega-docker-context.XXXXXX")
  trap 'rm -rf -- "$probe"' EXIT
  ctx="$probe/inputs"
  mkdir -p "$ctx/server/core" "$ctx/docker"
  cp .dockerignore "$ctx/.dockerignore"
  printf 'FROM scratch\nCOPY server/ /server/\nCOPY docker/ /docker/\n' > "$ctx/Dockerfile"
  printf 'tracked validation module stand-in' > "$ctx/server/core/credentials.ts"
  printf 'ordinary build input' > "$ctx/docker/proof.txt"
  denied=(server/core/credentials.json server/credentials.ts docker/credentials.json docker/credentials.ts
    server/core/.env server/core/.env.local server/core/test.db server/core/test.db-wal server/core/test.db-shm
    docker/test.key docker/test.pem)
  for path in "${denied[@]}"; do printf 'synthetic placeholder only' > "$ctx/$path"; done
  docker build --output "type=local,dest=$probe/export" "$ctx"
  cmp "$ctx/server/core/credentials.ts" "$probe/export/server/core/credentials.ts"
  cmp "$ctx/docker/proof.txt" "$probe/export/docker/proof.txt"
  for path in "${denied[@]}"; do [[ ! -e "$probe/export/$path" ]]; done
  echo "PASS: actual Docker build context preserves validation code and excludes all synthetic credential files"
)
docker build -f Dockerfile.owner-worker -t "$worker_image" .
docker build -f Dockerfile.owner-manager -t "$manager_image" .
docker build -t "$app_image" .
start_app() {
  docker run -d --name "$app" -v "$data:/data" -v "$workspace:/workspace" \
    -e VEGA_TOKEN=synthetic-owner-docker-check-only "$@" "$app_image" >/dev/null
  for _ in {1..80}; do
    if docker exec --user 1000:1000 "$app" node /app/docker/healthcheck.mjs; then return 0; fi
    sleep 2
  done
  return 1
}
stop_app() { docker stop "$app" >/dev/null; docker rm "$app" >/dev/null; }
# Start the actual legacy product image and create genuine pre-migration
# owner data through its original trusted UID supervisor.
start_app
docker exec --user 1000:1000 "$app" node --input-type=module -e '
 import assert from "node:assert/strict";import {cloudRequest} from "/app/shared/cloud-wire.mjs";
 const owner="fixture_wire_a",sock="/run/vega/cloud.sock";
 const id=await cloudRequest(sock,{kind:"ensure",owner});assert(!id.generation);
 await cloudRequest(sock,{kind:"fs",owner,method:"writeFile",args:[id.cwd+"/legacy-before.txt","original-uid:"+id.uid]});
 console.log("PASS: actual legacy app startup and old UID data");
'
stop_app
docker run --rm --network none -v "$data:/data" --entrypoint sh "$manager_image" -c "printf synthetic-controller-value >/data/fixture-secret"
docker run -d --name "$manager" --network none \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$data:/data" -v "$workspace:/workspace" -v "$control:/run/vega-control" \
  -e "VEGA_OWNER_WORKER_IMAGE=$worker_image" -e "VEGA_OWNER_DEPLOYMENT=$prefix" \
  -e "VEGA_OWNER_DATA_VOLUME=$data" -e "VEGA_OWNER_WORKSPACE_VOLUME=$workspace" -e "VEGA_OWNER_CONTROL_VOLUME=$control" \
  -e VEGA_OWNER_MEMORY_MB=1024 -e VEGA_OWNER_MAX_CONTAINERS=8 "$manager_image" >/dev/null
ready() {
  for _ in {1..60}; do
    [[ "$(docker inspect -f '{{.State.Health.Status}}' "$manager")" != healthy ]] || return 0
    sleep 2
  done
  return 1
}
ready
# The actual built website, configured opt-in, must use the manager socket
# without possessing the host daemon or falling back to its own supervisor.
start_app -v "$control:/run/vega-control" -e VEGA_CLOUD_BACKEND=owner-docker -e VEGA_CLOUD_SOCKET=/run/vega-control/service/cloud.sock
docker exec --user 1000:1000 "$app" node --input-type=module -e '
 import assert from "node:assert/strict";import {cloudRequest} from "/app/shared/cloud-wire.mjs";import {access} from "node:fs/promises";
 const id=await cloudRequest("/run/vega-control/service/cloud.sock",{kind:"ensure",owner:"fixture_wire_a"});
 assert(id.generation);await assert.rejects(access("/var/run/docker.sock"));console.log("PASS: actual new app startup without Docker socket");
'
stop_app
wire() {
  docker run --rm --network none --user 1000:1000 --entrypoint node \
    -v "$control:/run/vega-control" -v "$PWD:/repo:ro" "$worker_image" /repo/tests/owner-docker-wire-fixture.mjs "$@"
}
wire_output=$(wire initial)
printf '%s\n' "$wire_output"
old_generation=$(printf '%s\n' "$wire_output" | sed -n 's/^GENERATION=//p')
[[ "$old_generation" =~ ^[a-f0-9]{64}$ ]]
# Stop one actual worker while the manager is still alive. Bound prior
# requests must reject, not create the next worker, even after cache expiry.
old_id=$(docker ps -aq --no-trunc --filter "label=io.vega.owner-deployment=$prefix" --filter "label=io.vega.owner-id=fixture_wire_a")
[[ "$old_id" =~ ^[a-f0-9]{64}$ ]]
docker stop "$old_id" >/dev/null
sleep 3
wire stale "$old_generation"
[[ "$(docker inspect -f '{{.State.Running}}' "$old_id")" == false ]]
[[ "$(docker ps -aq --no-trunc --filter "label=io.vega.owner-deployment=$prefix" --filter "label=io.vega.owner-id=fixture_wire_a")" == "$old_id" ]]
# Same container ID can have a different PID namespace after an external
# start. Old generation proof must reject regardless of worker startup.
docker start "$old_id" >/dev/null
wire stale "$old_generation"
[[ "$(docker ps -aq --no-trunc --filter "label=io.vega.owner-deployment=$prefix" --filter "label=io.vega.owner-id=fixture_wire_a")" == "$old_id" ]]
# Kill the actual manager, not its worker; the next generation must not
# replay prior commands, and owner data must remain byte-identical.
# A plausible label/name is not a durable generation record. Deliberately
# create a synthetic unrecorded, wrong-volume collision; restart must refuse
# and leave it intact (and must not partially remove the proven workers).
collision_owner=fixture_collision
collision="vega-$prefix-$(printf %s "$collision_owner" | sha256sum | cut -c1-32)"
docker create --name "$collision" --network none --label "io.vega.owner-deployment=$prefix" \
  --label io.vega.owner-protocol=1 --label "io.vega.owner-id=$collision_owner" \
  --entrypoint sh "$worker_image" -c 'exit 0' >/dev/null
docker kill "$manager" >/dev/null
docker start "$manager" >/dev/null
for _ in {1..40}; do
  [[ "$(docker inspect -f '{{.State.Running}}' "$manager")" == false ]] && break
  sleep 1
done
[[ "$(docker inspect -f '{{.State.Running}}' "$manager")" == false ]]
docker inspect "$collision" >/dev/null
docker rm "$collision" >/dev/null
docker start "$manager" >/dev/null
ready
wire restart
# App/H3 fixture runs as the website UID, without Docker socket. The
# repository is the disposable read-only GitHub checkout, never a user
# machine. The worker image includes the same Chromium/Git/tool binaries.
docker run --rm --user 1000:1000 --entrypoint node --workdir /repo \
  -v "$control:/run/vega-control" -v "$data:/data" -v "$workspace:/workspace" \
  -v "$PWD:/repo:ro" -e VEGA_TEST_OWNER_DOCKER=1 \
  -e VEGA_CLOUD_BACKEND=owner-docker -e VEGA_CLOUD_ISOLATION=1 \
  -e VEGA_CLOUD_SOCKET=/run/vega-control/service/cloud.sock -e VEGA_CLOUD_EXEC=/repo/docker/cloud-exec.mjs \
  -e VEGA_CHROMIUM_NO_SANDBOX=1 \
  "$worker_image" --import tsx --test tests/owner-docker-app.fixture.ts

# Stop all worker generations and prove the same original default image can
# read the new mode's files and legacy UID after rollback. Never delete the
# application's data/workspace volumes as part of switching mode.
docker stop "$manager" >/dev/null
start_app
docker exec --user 1000:1000 "$app" node --input-type=module -e '
 import assert from "node:assert/strict";import {cloudRequest} from "/app/shared/cloud-wire.mjs";
 const owner="fixture_wire_a",sock="/run/vega/cloud.sock";
 const id=await cloudRequest(sock,{kind:"ensure",owner});assert(!id.generation);
 const read=path=>cloudRequest(sock,{kind:"fs",owner,method:"readFile",args:[id.cwd+"/"+path,"utf8"]});
 assert.equal(await read("legacy-before.txt"),"original-uid:"+id.uid);assert.equal(await read("data.bin"),"owner-a-contents");
 console.log("PASS: actual old mode restart and retained same-owner data after rollback");
'
stop_app
