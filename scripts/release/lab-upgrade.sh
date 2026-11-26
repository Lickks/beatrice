#!/usr/bin/env bash
# Rehearse the offline SQL upgrade against disposable databases on runner 227.
set -euo pipefail
archive=${1:?archive required}
baseline=${2:?baseline SHA required}
from=${3:?previous server version required}
version=${4:?target version required}
[[ "$baseline" =~ ^[a-f0-9]{40}$ && "$from" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
git merge-base --is-ancestor "$baseline" HEAD
name="beatrice-release-db-${CI_JOB_ID:-$$}"
password=$(openssl rand -hex 16)
work=$(mktemp -d)
cleanup() {
  docker rm -fv "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
docker run -d --name "$name" --network none -e "MYSQL_ROOT_PASSWORD=$password" mysql:8.0 >/dev/null
mysql() { docker exec -i -e "MYSQL_PWD=$password" "$name" mysql -N -uroot "$@"; }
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
