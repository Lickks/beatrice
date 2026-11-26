#!/usr/bin/env bash
# Rehearse the offline SQL upgrade against disposable databases on runner 227.
set -euo pipefail
archive=${1:?archive required}
baseline=${2:?baseline SHA required}
from=${3:?previous server version required}
version=${4:?target version required}
[[ "$baseline" =~ ^[a-f0-9]{40}$ && "$from" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
git merge-base --is-ancestor "$baseline" HEAD
name="beatrice-release-lab-${CI_JOB_ID:-$$}"
db="$name-db"
cp="$name-cp"
node="$name-node"
objects="$name-objects"
keys="$name-signing"
password=$(openssl rand -hex 16)
work=$(mktemp -d)
cleanup() {
  local code=$?
  if ((code != 0)); then
    docker logs --tail 25 "$cp" 2>/dev/null || true
    docker logs --tail 25 "$node" 2>/dev/null || true
  fi
  docker rm -fv "$node" "$cp" "$objects" "$db" >/dev/null 2>&1 || true
  docker volume rm "$keys" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
docker network create --internal "$name" >/dev/null
docker run -d --name "$db" --network "$name" --network-alias mysql \
  -e "MYSQL_ROOT_PASSWORD=$password" mysql:8.0 >/dev/null
mysql() { docker exec -i -e "MYSQL_PWD=$password" "$db" mysql -N -uroot "$@"; }
for _ in {1..90}; do
  if mysql -e 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 2
done
mysql -e 'SELECT 1'
tar -xzf "$archive" -C "$work" --wildcards "beatrice-release-$version/sql/*"
sql="$work/beatrice-release-$version/sql"
for role in control node; do
  database="upgrade_$role"
  expected="fresh_$role"
  mysql -e "CREATE DATABASE $database CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
            CREATE DATABASE $expected CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;"
  git show "$baseline:deploy/production/sql/init-schema-$role.sql" | mysql "$database"
  migration="$sql/alter-$role-$from-to-$version.sql"
  if [[ -f "$migration" ]]; then mysql "$database" < "$migration"; fi
  mysql "$expected" < "$sql/init-schema-$role.sql"
  columns='SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,COLUMN_NAME'
  mysql "$database" -e "$columns" > "$work/$role.upgrade"
  mysql "$expected" -e "$columns" > "$work/$role.fresh"
  diff -u "$work/$role.fresh" "$work/$role.upgrade"
  version_query='SELECT component,version FROM schema_meta ORDER BY component'
  mysql "$database" -e "$version_query" > "$work/$role.upgrade-version"
  mysql "$expected" -e "$version_query" > "$work/$role.fresh-version"
  diff -u "$work/$role.fresh-version" "$work/$role.upgrade-version"
  echo "$role 升级后的列和 schema_meta 与新装一致"
done

tar -xOf "$archive" "beatrice-release-$version/manifest.json" > "$work/manifest.json"
declare -A images
for role in control-plane execution-node; do
  tag="beatrice-$role:$version"
  id=$(python3 -c 'import json,sys; print(next(image["id"] for image in json.load(open(sys.argv[1]))["images"] if image["tag"] == sys.argv[2]))' \
    "$work/manifest.json" "$tag")
  [[ "$id" =~ ^sha256:[a-f0-9]{64}$ ]]
  if ! docker image inspect "$id" >/dev/null 2>&1; then
    tar -xOf "$archive" "beatrice-release-$version/images/beatrice-$role-$version.tar" | docker load
  fi
  docker image inspect "$id" >/dev/null
  images[$role]=$id
done

seed=$(openssl rand -hex 16)
credential=$(openssl rand -hex 24)
mysql -e "CREATE USER 'rehearsal'@'%' IDENTIFIED BY '$seed';
          GRANT ALL ON upgrade_control.* TO 'rehearsal'@'%';
          GRANT ALL ON upgrade_node.* TO 'rehearsal'@'%';"
db_env=(-e AWB_MYSQL_HOST=mysql -e AWB_MYSQL_USER=rehearsal -e "AWB_MYSQL_PASSWORD=$seed")
docker run -d --name "$objects" --network "$name" --network-alias objects \
  -e MINIO_ROOT_USER=rehearsal -e "MINIO_ROOT_PASSWORD=$seed" \
  --entrypoint /opt/bitnami/minio/bin/minio bitnamilegacy/minio:2025.4.22-debian-12-r2 server /bitnami/minio/data >/dev/null
for _ in {1..60}; do
  if docker exec "$objects" curl -fsS http://127.0.0.1:9000/minio/health/ready >/dev/null 2>&1; then break; fi
  sleep 2
done
docker exec "$objects" curl -fsS http://127.0.0.1:9000/minio/health/ready
docker volume create "$keys" >/dev/null
docker run -d --name "$cp" --network "$name" --network-alias cp "${db_env[@]}" \
  -e AWB_MYSQL_DATABASE=upgrade_control -e AWB_CONTROL_MYSQL_DATABASE=upgrade_control \
  -e AWB_OBJECT_STORE_ENDPOINT=objects:9000 -e AWB_OBJECT_STORE_SECURE=false \
  -e AWB_OBJECT_STORE_ACCESS_KEY=rehearsal -e "AWB_OBJECT_STORE_SECRET_KEY=$seed" \
  -e AWB_OBJECT_STORE_BUCKET=beatrice-release -e "AWB_ADMIN_TOKEN=$seed" \
  -e AWB_TOKEN_SIGNING_PRIVATE_KEY=/data/signing/node-token.key \
  -e AWB_TOKEN_SIGNING_PUBLIC_KEY=/data/signing/node-token.pub \
  -e "AWB_BOOTSTRAP_NODES_JSON=[{\"node_id\":\"release-node\",\"name\":\"Release rehearsal\",\"public_url\":\"http://node:8788\",\"credential\":\"$credential\"}]" \
  -v "$keys:/data/signing" "${images[control-plane]}" >/dev/null
ready() {
  local container=$1
  for _ in {1..90}; do
    if docker exec "$container" curl -fsS --max-time 5 http://127.0.0.1:8788/ready 2>/dev/null; then
      echo
      return
    fi
    sleep 2
  done
  echo "$container 未就绪" >&2
  return 1
}
ready "$cp"
docker run -d --name "$node" --network "$name" --network-alias node "${db_env[@]}" \
  --cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -e AWB_MYSQL_DATABASE=upgrade_node -e AWB_CONTROL_PLANE_URL=http://cp:8788 \
  -e AWB_NODE_ID=release-node -e AWB_NODE_PUBLIC_URL=http://node:8788 \
  -e AWB_NODE_MANAGEMENT_URL=http://node:8788 -e "AWB_NODE_CREDENTIAL=$credential" \
  -e AWB_TOKEN_SIGNING_PUBLIC_KEY=/keys/node-token.pub \
  -v "$keys:/keys:ro" "${images[execution-node]}" >/dev/null
ready "$node"
for _ in {1..30}; do
  reported=$(mysql upgrade_control -e "SELECT IFNULL(server_version,'') FROM nodes WHERE id='release-node'")
  if [[ "$reported" == "$version" ]]; then break; fi
  sleep 2
done
[[ "$reported" == "$version" ]]
echo "控制面和执行节点就绪，节点上报版本 $reported"

tooling=$(cd "$(dirname "$0")" && pwd)
mkdir "$work/publish"
archive_commit=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["commit"])' "$work/manifest.json")
docker run --rm --network "$name" --user "$(id -u):$(id -g)" \
  -v "$tooling:/tooling:ro" -v "$work/publish:/work" \
  -e "BEATRICE_RELEASE_ADMIN_TOKEN=$seed" -e "BEATRICE_RELEASE_APPROVED=$version" \
  node:24-bookworm-slim node /tooling/lab-publish.mjs /work "$version" "$archive_commit"
