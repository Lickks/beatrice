#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
EXPORT="$ROOT/deploy/production/offline/export-release.sh"
IMPORT="$ROOT/deploy/production/offline/import-release.sh"
SCHEMA="$ROOT/deploy/production/offline/manifest.schema.json"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_contains() { grep -Fq -- "$2" "$1" || fail "$1 does not contain: $2"; }
assert_not_contains() { ! grep -Eqi -- "$2" "$1" || fail "$1 unexpectedly contains: $2"; }

bash -n "$EXPORT" "$IMPORT"
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$SCHEMA"

assert_contains "$EXPORT" 'npm ci'
assert_contains "$EXPORT" 'npm run build'
assert_contains "$EXPORT" 'pnpm --filter @cindy/maker-cc-manager bundle'
assert_contains "$EXPORT" 'mysql:8.0.40'
assert_contains "$EXPORT" 'git status --porcelain'
assert_contains "$EXPORT" '--allow-dirty'
assert_contains "$EXPORT" "-name '.env'"
assert_contains "$EXPORT" '-name migration-export'
assert_not_contains "$IMPORT" 'docker[[:space:]]+(pull|build)|npm[[:space:]]+(ci|install)|pnpm[[:space:]]+install'

RELEASE="$TMP/beatrice-release-1.2.3"
FAKE_BIN="$TMP/bin"
mkdir -p "$RELEASE/images" "$FAKE_BIN"
printf '1.2.3\n' > "$RELEASE/VERSION"
for archive in cp.tar node.tar mysql.tar; do printf 'fake %s\n' "$archive" > "$RELEASE/images/$archive"; done
cat > "$RELEASE/manifest.json" <<'JSON'
{
  "version": "1.2.3",
  "commit": "0123456789012345678901234567890123456789",
  "dirty": false,
  "created_at": "2026-08-19T00:00:00Z",
  "images": [
    {"tag": "beatrice-control-plane:1.2.3", "id": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "repo_digests": [], "archive": "images/cp.tar"},
    {"tag": "beatrice-execution-node:1.2.3", "id": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "repo_digests": [], "archive": "images/node.tar"},
    {"tag": "mysql:8.0.40", "id": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", "repo_digests": ["mysql@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"], "archive": "images/mysql.tar"}
  ]
}
JSON
(cd "$RELEASE" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)

cat > "$FAKE_BIN/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [[ ${1:-} == load && ${2:-} == -i ]]; then
  printf 'Loaded image from %s\n' "$3"
  exit 0
fi
if [[ ${1:-} == image && ${2:-} == inspect && ${3:-} == --format ]]; then
  case "$5" in
    beatrice-control-plane:1.2.3) printf 'sha256:%064d\n' 0 | tr 0 a ;;
    beatrice-execution-node:1.2.3) printf 'sha256:%064d\n' 0 | tr 0 b ;;
    mysql:8.0.40) printf 'sha256:%064d\n' 0 | tr 0 c ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
SH
chmod +x "$FAKE_BIN/docker"
REAL_PYTHON3=$(command -v python)
"$REAL_PYTHON3" -c 'import sys; assert sys.version_info.major == 3'
cat > "$FAKE_BIN/python3" <<SH
#!/usr/bin/env bash
set -e
args=()
for arg in "\$@"; do
  if [[ \$arg == /?/* ]]; then arg=\$(cygpath -w "\$arg"); fi
  args+=("\$arg")
done
exec "$REAL_PYTHON3" "\${args[@]}"
SH
chmod +x "$FAKE_BIN/python3"
FAKE_DOCKER_LOG="$TMP/docker.log" PATH="$FAKE_BIN:$PATH" bash "$IMPORT" "$RELEASE" >/dev/null
[[ $(grep -c '^load -i ' "$TMP/docker.log") -eq 3 ]] || fail "expected exactly three docker load calls"
[[ $(grep -c '^image inspect ' "$TMP/docker.log") -eq 3 ]] || fail "expected exactly three docker inspect calls"
assert_not_contains "$TMP/docker.log" 'pull|build|install'

mkdir -p "$TMP/sensitive/data" "$TMP/sensitive/keys" "$TMP/sensitive/migration-export"
touch "$TMP/sensitive/.env"
if ! find "$TMP/sensitive" \( -type d \( -name data -o -name keys -o -name migration-export \) -o -type f -name '.env' \) -print -quit | grep -q .; then
  fail "sensitive path exclusion predicate did not detect fixtures"
fi

printf 'PASS: release scripts\n'
