#!/usr/bin/env bash
set -Eeuo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${VEGA_TEST_IMAGE_SMOKE:-}" == 1 ]] ||
  { echo "Image smoke requires explicitly enabled disposable GitHub-hosted CI" >&2; exit 1; }
image=${1:?local image reference}
prefix="vega-image-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
[[ "$prefix" =~ ^vega-image-ci-[0-9]+-[0-9]+$ ]]
app="$prefix-app"; mysql="$prefix-mysql"; network="$prefix-net"
volumes=("$prefix-sqlite-data" "$prefix-sqlite-work" "$prefix-mysql-data" "$prefix-mysql-work" "$prefix-db")
# All credentials below are made solely for disposable CI fixtures.
export VEGA_IMAGE_FIXTURE_TOKEN="$prefix-fixture-token"
mysql_password="$prefix-fixture-mysql"
mysql_root="$prefix-fixture-root"
for name in "$app" "$mysql"; do
  if docker container inspect "$name" >/dev/null 2>&1; then echo "Fixture container collision" >&2; exit 1; fi
done
for name in "${volumes[@]}"; do
  if docker volume inspect "$name" >/dev/null 2>&1; then echo "Fixture volume collision" >&2; exit 1; fi
done
if docker network inspect "$network" >/dev/null 2>&1; then echo "Fixture network collision" >&2; exit 1; fi
tmp=$(mktemp -d "${RUNNER_TEMP}/vega-image-smoke.XXXXXX")
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ $rc != 0 ]]; then docker logs --tail 100 "$app" || true; docker logs --tail 60 "$mysql" || true; fi
  docker rm -f "$app" "$mysql" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker volume rm "${volumes[@]}" >/dev/null 2>&1 || true
  rm -rf -- "$tmp"
  exit "$rc"
}
trap cleanup EXIT
# Real Docker context matcher with harmless stand-ins only. Check the exact
# validation-code exception and the unchanged exclusions before any publication.
context="$tmp/context"
mkdir -p "$context/server/core" "$context/docker"
cp .dockerignore "$context/.dockerignore"
printf 'FROM scratch\nCOPY server/ /server/\nCOPY docker/ /docker/\n' > "$context/Dockerfile"
printf 'validation source stand-in' > "$context/server/core/credentials.ts"
printf 'ordinary build input' > "$context/docker/proof.txt"
denied=(server/core/credentials.json server/credentials.ts docker/credentials.json docker/credentials.ts
  server/core/.env server/core/.env.local server/core/test.db server/core/test.db-wal server/core/test.db-shm
  docker/test.key docker/test.pem)
for path in "${denied[@]}"; do printf 'synthetic excluded file' > "$context/$path"; done
docker build --output "type=local,dest=$tmp/context-export" "$context"
cmp "$context/server/core/credentials.ts" "$tmp/context-export/server/core/credentials.ts"
cmp "$context/docker/proof.txt" "$tmp/context-export/docker/proof.txt"
for path in "${denied[@]}"; do [[ ! -e "$tmp/context-export/$path" ]]; done
echo "PASS: Docker context keeps tracked validation code and rejects synthetic secret files"
# Same actual built image, not a mocked container path.
docker run --rm --pull=never --network none --entrypoint node "$image" /app/docker/isolation-check.mjs
docker run --rm --pull=never --network none --entrypoint node "$image" --input-type=module -e '
 import assert from "node:assert/strict";
 import {readFile} from "node:fs/promises";
 import {join} from "node:path";
 import {createHash} from "node:crypto";
 const root="/app/.output/public/clients";
 const {version,assets}=JSON.parse(await readFile(join(root,"manifest.json"),"utf8"));
 assert(version);
 const expected=["windows-amd64","linux-amd64","linux-arm64","darwin-amd64","darwin-arm64"];
 assert.deepEqual(Object.keys(assets).sort(),expected.slice().sort());
 for (const platform of expected) {
   const a=assets[platform], name="vega-local-"+platform+(platform.startsWith("windows-")?".exe":"");
   assert.equal(a.file,name);
   const data=await readFile(join(root,name));
   assert.equal(a.size,data.length);assert(data.length>0);
   assert.equal(a.sha256,createHash("sha256").update(data).digest("hex"));
 }
 console.log("PASS: all five bundled native client binaries match their manifest");
'
docker network create "$network" >/dev/null
for name in "${volumes[@]}"; do docker volume create "$name" >/dev/null; done
start_app() {
  local mode=$1
  local -a backend=()
  if [[ "$mode" == mysql ]]; then
    backend+=(-e DB_TYPE=mysql -e MYSQL_HOST=fixture-mysql -e MYSQL_DATABASE=vega_fixture -e MYSQL_USER=vega_fixture -e "MYSQL_PASSWORD=$mysql_password")
  fi
  docker run -d --pull=never --name "$app" --network "$network" --stop-timeout 35 --shm-size 1g \
    -p 127.0.0.1::8080 -e "VEGA_TOKEN=$VEGA_IMAGE_FIXTURE_TOKEN" \
    -v "$prefix-$mode-data:/data" -v "$prefix-$mode-work:/workspace" \
    "${backend[@]}" "$image" >/dev/null
  for _ in {1..80}; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$app")" == true ]] || return 1
    if docker exec --user 1000:1000 "$app" node /app/docker/healthcheck.mjs; then
      addr=$(docker port "$app" 8080/tcp)
      [[ "$addr" =~ ^127\.0\.0\.1:[0-9]+$ ]]
      base="http://$addr"
      return 0
    fi
    sleep 2
  done
  return 1
}
stop_app() { docker stop "$app" >/dev/null; docker rm "$app" >/dev/null; }
workspace_receipt() {
  local phase=$1
  docker exec --user 1000:1000 "$app" node --input-type=module -e '
    import assert from "node:assert/strict";
    import {cloudRequest} from "/app/shared/cloud-wire.mjs";
    const owner="fixture_image_smoke",sock="/run/vega/cloud.sock",phase=process.argv[1];
    const id=await cloudRequest(sock,{kind:"ensure",owner});
    assert(id.uid>=10001);const file=id.cwd+"/image-fixture.txt";
    const rpc=(method,args)=>cloudRequest(sock,{kind:"fs",owner,method,args});
    if(phase==="initial")await rpc("writeFile",[file,"image-fixture-original:"+id.uid]);
    assert.equal(await rpc("readFile",[file,"utf8"]),"image-fixture-original:"+id.uid);
    console.log("PASS: "+phase+" exact cloud UID/workspace receipt");
  ' "$phase"
}
smoke_backend() {
  local mode=$1
  start_app "$mode"
  node tests/vega-image-smoke-http.mjs "$base" "$mode" initial "$tmp/$mode.json"
  workspace_receipt initial
  stop_app
  start_app "$mode"
  node tests/vega-image-smoke-http.mjs "$base" "$mode" restored "$tmp/$mode.json"
  workspace_receipt restored
  if [[ "$mode" == sqlite ]]; then
    docker exec --user 1000:1000 "$app" node --input-type=module -e '
      import assert from "node:assert/strict";import {DatabaseSync} from "node:sqlite";
      const db=new DatabaseSync("/data/vega.db",{readOnly:true});
      try {assert(db.prepare("SELECT COUNT(*) AS count FROM web_users").get().count>=1);}
      finally {db.close();}
      console.log("PASS: actual default SQLite database contains persisted user data");
    '
  fi
  stop_app
}
smoke_backend sqlite
docker run -d --name "$mysql" --network "$network" --network-alias fixture-mysql \
  -e "MYSQL_ROOT_PASSWORD=$mysql_root" -e MYSQL_DATABASE=vega_fixture \
  -e MYSQL_USER=vega_fixture -e "MYSQL_PASSWORD=$mysql_password" -v "$prefix-db:/var/lib/mysql" mysql:8.4 \
  --character-set-server=utf8mb4 --collation-server=utf8mb4_bin >/dev/null
mysql_query() { docker exec -e "MYSQL_PWD=$mysql_password" "$mysql" mysql -h 127.0.0.1 -u vega_fixture -D vega_fixture -Nse "$1"; }
mysql_ready=false
for _ in {1..80}; do
  [[ "$(docker inspect -f '{{.State.Running}}' "$mysql")" == true ]]
  if [[ "$(mysql_query 'SELECT 1' 2>/dev/null || true)" == 1 ]]; then mysql_ready=true; break; fi
  sleep 2
done
[[ "$mysql_ready" == true ]]
smoke_backend mysql
rows=$(mysql_query 'SELECT COUNT(*) FROM web_users')
[[ "$rows" =~ ^[1-9][0-9]*$ ]]
echo "PASS: actual MySQL 8.4 database contains persisted user data"
