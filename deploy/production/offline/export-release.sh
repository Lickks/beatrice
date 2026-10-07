#!/usr/bin/env bash
set -euo pipefail

ALLOW_DIRTY=0
CREATE_TARBALL=0
OUTPUT_PARENT=""

usage() {
  printf '%s\n' 'Usage: deploy/production/offline/export-release.sh [--allow-dirty] [--tar] [--output DIR] VERSION' '' 'Build a self-contained offline release. Run this command from the repository root.'
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
require_command() { command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"; }

while (($#)); do
  case "$1" in
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --tar) CREATE_TARBALL=1 ;;
    --output)
      shift
      (($#)) || die "--output requires a directory"
      OUTPUT_PARENT=$1
      ;;
    -h|--help) usage; exit 0 ;;
    --*) die "unknown option: $1" ;;
    *)
      [[ -z ${VERSION:-} ]] || die "only one version may be specified"
      VERSION=$1
      ;;
  esac
  shift
done

[[ -n ${VERSION:-} ]] || { usage >&2; exit 2; }
[[ $VERSION =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || die "version contains unsupported characters: $VERSION"

require_command git
require_command bun
require_command docker
require_command sha256sum
if ((CREATE_TARBALL)); then require_command tar; fi

REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git repository"
[[ $(pwd -P) == "$(cd "$REPO_ROOT" && pwd -P)" ]] || die "run this script from the repository root"

COMMIT=$(git rev-parse HEAD)
if [[ -n $(git status --porcelain --untracked-files=normal) ]]; then
  DIRTY=true
  ((ALLOW_DIRTY)) || die "git work tree is dirty; commit/stash changes or pass --allow-dirty"
else
  DIRTY=false
fi

# 默认落仓库根统一发版产物树 release/<版本>/server(与客户端共用同一棵版本树);
# --output 仍可指到别处(如外接盘)。
OUTPUT_PARENT=${OUTPUT_PARENT:-$REPO_ROOT/release/$VERSION/server}
mkdir -p "$OUTPUT_PARENT"
OUTPUT_PARENT=$(cd "$OUTPUT_PARENT" && pwd -P)
RELEASE_NAME="beatrice-release-$VERSION"
RELEASE_DIR="$OUTPUT_PARENT/$RELEASE_NAME"
[[ ! -e $RELEASE_DIR ]] || die "release path already exists: $RELEASE_DIR"

CONTROL_TAG="beatrice-control-plane:$VERSION"
NODE_TAG="beatrice-execution-node:$VERSION"

printf 'Building Admin UI...\n'
(cd "$REPO_ROOT/server/control-plane/frontend" && bun install --frozen-lockfile && bun run build)

printf 'Building production images...\n'
BUILD_ARGS=()
if [[ -n ${AWB_BUILD_DEBIAN_MIRROR:-} ]]; then
  [[ $AWB_BUILD_DEBIAN_MIRROR == https://* ]] || die "AWB_BUILD_DEBIAN_MIRROR must use HTTPS"
  BUILD_ARGS+=(--build-arg "DEBIAN_MIRROR=$AWB_BUILD_DEBIAN_MIRROR")
fi
if [[ -n ${AWB_BUILD_PYTHON_INDEX:-} ]]; then
  [[ $AWB_BUILD_PYTHON_INDEX == https://* ]] || die "AWB_BUILD_PYTHON_INDEX must use HTTPS"
  BUILD_ARGS+=(--build-arg "PYTHON_PACKAGE_INDEX=$AWB_BUILD_PYTHON_INDEX")
fi
for proxy_arg in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
  if [[ -n ${!proxy_arg:-} ]]; then
    BUILD_ARGS+=(--build-arg "$proxy_arg")
  fi
done
docker build --provenance=false "${BUILD_ARGS[@]}" -f "$REPO_ROOT/deploy/docker/Dockerfile" --target control-plane -t "$CONTROL_TAG" "$REPO_ROOT"
docker build --provenance=false "${BUILD_ARGS[@]}" -f "$REPO_ROOT/deploy/docker/Dockerfile" --target execution-node -t "$NODE_TAG" "$REPO_ROOT"

EXPECTED_CLAUDE_CODE_VERSION=$(sed -n 's/^ARG CLAUDE_CODE_VERSION=//p' "$REPO_ROOT/deploy/docker/Dockerfile")
[[ -n $EXPECTED_CLAUDE_CODE_VERSION ]] || die "CLAUDE_CODE_VERSION is not pinned in deploy/docker/Dockerfile"
ACTUAL_CLAUDE_CODE_VERSION=$(docker run --rm --entrypoint claude "$NODE_TAG" --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
[[ $ACTUAL_CLAUDE_CODE_VERSION == "$EXPECTED_CLAUDE_CODE_VERSION" ]] \
  || die "execution node Claude Code version mismatch: expected $EXPECTED_CLAUDE_CODE_VERSION, got ${ACTUAL_CLAUDE_CODE_VERSION:-unknown}"
printf 'Verified Claude Code %s in %s.\n' "$ACTUAL_CLAUDE_CODE_VERSION" "$NODE_TAG"

EXPECTED_CODEX_VERSION=$(sed -n 's/^ARG CODEX_VERSION=//p' "$REPO_ROOT/deploy/docker/Dockerfile")
[[ -n $EXPECTED_CODEX_VERSION ]] || die "CODEX_VERSION is not pinned in deploy/docker/Dockerfile"
ACTUAL_CODEX_VERSION=$(docker run --rm --entrypoint /opt/awb/codex/packages/standalone/current/codex "$NODE_TAG" --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
[[ $ACTUAL_CODEX_VERSION == "$EXPECTED_CODEX_VERSION" ]] \
  || die "execution node Codex version mismatch: expected $EXPECTED_CODEX_VERSION, got ${ACTUAL_CODEX_VERSION:-unknown}"
printf 'Verified Codex %s in %s.\n' "$ACTUAL_CODEX_VERSION" "$NODE_TAG"

cleanup() {
  if [[ -n ${STAGING_DIR:-} && -d ${STAGING_DIR:-} ]]; then rm -rf "$STAGING_DIR"; fi
}
trap cleanup EXIT
STAGING_DIR=$(mktemp -d "$OUTPUT_PARENT/${RELEASE_NAME}.staging.XXXXXX")
mkdir -p "$STAGING_DIR/images" "$STAGING_DIR/docs" "$STAGING_DIR/sql"

for doc in '部署手册-生产总览.md' '部署手册-生产-CP.md' '部署手册-生产-Node.md'; do
  cp "$REPO_ROOT/docs/ops/$doc" "$STAGING_DIR/docs/$doc"
done
cp "$REPO_ROOT/deploy/production/sql/"*.sql "$STAGING_DIR/sql/"
printf '%s\n' "$VERSION" > "$STAGING_DIR/VERSION"

declare -a IMAGE_TAGS=("$CONTROL_TAG" "$NODE_TAG")
declare -a IMAGE_ARCHIVES=("images/beatrice-control-plane-$VERSION.tar" "images/beatrice-execution-node-$VERSION.tar")
declare -a IMAGE_IDS=()
declare -a IMAGE_REPO_DIGESTS=()
for tag in "${IMAGE_TAGS[@]}"; do
  IMAGE_IDS+=("$(docker image inspect --format '{{.Id}}' "$tag")")
  IMAGE_REPO_DIGESTS+=("$(docker image inspect --format '{{json .RepoDigests}}' "$tag")")
done
for i in "${!IMAGE_TAGS[@]}"; do
  tag=${IMAGE_TAGS[$i]}
  archive="$STAGING_DIR/${IMAGE_ARCHIVES[$i]}"
  printf 'Saving %s...\n' "$tag"
  saved=0
  for attempt in 1 2 3; do
    rm -f "$archive"
    if docker save -o "$archive" "$tag" && [[ -s "$archive" ]]; then
      saved=1
      break
    fi
    printf 'Image export failed for %s (attempt %d/3).\n' "$tag" "$attempt" >&2
    sleep 2
  done
  ((saved)) || die "failed to export image after 3 attempts: $tag"
done

export RELEASE_VERSION="$VERSION" RELEASE_COMMIT="$COMMIT" RELEASE_DIRTY="$DIRTY" RELEASE_CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export RELEASE_IMAGE_TAGS="$(printf '%s\n' "${IMAGE_TAGS[@]}")"
export RELEASE_IMAGE_ARCHIVES="$(printf '%s\n' "${IMAGE_ARCHIVES[@]}")"
export RELEASE_IMAGE_IDS="$(printf '%s\n' "${IMAGE_IDS[@]}")"
export RELEASE_IMAGE_REPO_DIGESTS="$(printf '%s\n' "${IMAGE_REPO_DIGESTS[@]}")"
manifest_path="$STAGING_DIR/manifest.json"
if command -v cygpath >/dev/null 2>&1; then
  manifest_path=$(cygpath -w "$manifest_path")
fi
node - "$manifest_path" <<'JS'
const fs = require('node:fs');

const lines = (name) => process.env[name].split(/\r?\n/).filter(Boolean);
const tags = lines('RELEASE_IMAGE_TAGS');
const archives = lines('RELEASE_IMAGE_ARCHIVES');
const ids = lines('RELEASE_IMAGE_IDS');
const repoDigests = lines('RELEASE_IMAGE_REPO_DIGESTS');
const images = tags.map((tag, index) => ({
  tag,
  id: ids[index],
  repo_digests: JSON.parse(repoDigests[index]),
  archive: archives[index],
}));
const manifest = {
  version: process.env.RELEASE_VERSION,
  commit: process.env.RELEASE_COMMIT,
  dirty: process.env.RELEASE_DIRTY === 'true',
  created_at: process.env.RELEASE_CREATED_AT,
  images,
};
fs.writeFileSync(process.argv[2], `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
JS

if find "$STAGING_DIR" \( -type d \( -name data -o -name keys -o -name migration-export \) -o -type f \( -name '.env' -o -name '*.sh' \) \) -print -quit | grep -q .; then
  die "runtime data, env files, or scripts entered release staging directory"
fi

(cd "$STAGING_DIR" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv "$STAGING_DIR" "$RELEASE_DIR"
STAGING_DIR=""

if ((CREATE_TARBALL)); then
  TAR_PATH="$OUTPUT_PARENT/$RELEASE_NAME.tar.gz"
  [[ ! -e $TAR_PATH ]] || die "archive already exists: $TAR_PATH"
  tar -C "$OUTPUT_PARENT" -czf "$TAR_PATH" "$RELEASE_NAME"
  printf 'Created %s\n' "$TAR_PATH"
fi
printf 'Created %s\n' "$RELEASE_DIR"
