#!/usr/bin/env bash
set -euo pipefail

MYSQL_IMAGE="mysql:8.0.40"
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
require_command npm
require_command pnpm
require_command docker
require_command python3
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

OUTPUT_PARENT=${OUTPUT_PARENT:-$REPO_ROOT}
mkdir -p "$OUTPUT_PARENT"
OUTPUT_PARENT=$(cd "$OUTPUT_PARENT" && pwd -P)
RELEASE_NAME="beatrice-release-$VERSION"
RELEASE_DIR="$OUTPUT_PARENT/$RELEASE_NAME"
[[ ! -e $RELEASE_DIR ]] || die "release path already exists: $RELEASE_DIR"

CONTROL_TAG="beatrice-control-plane:$VERSION"
NODE_TAG="beatrice-execution-node:$VERSION"

printf 'Building Admin UI...\n'
(cd "$REPO_ROOT/admin-ui" && npm ci && npm run build)
printf 'Building cc-mgr bundle...\n'
(cd "$REPO_ROOT/client" && pnpm --filter @cindy/maker-cc-manager bundle)

printf 'Building production images...\n'
docker build --provenance=false -f "$REPO_ROOT/deploy/docker/Dockerfile" --target control-plane -t "$CONTROL_TAG" "$REPO_ROOT"
docker build --provenance=false -f "$REPO_ROOT/deploy/docker/Dockerfile" --target execution-node -t "$NODE_TAG" "$REPO_ROOT"
docker image inspect "$MYSQL_IMAGE" >/dev/null 2>&1 || docker pull "$MYSQL_IMAGE"

cleanup() {
  if [[ -n ${STAGING_DIR:-} && -d ${STAGING_DIR:-} ]]; then rm -rf "$STAGING_DIR"; fi
}
trap cleanup EXIT
STAGING_DIR=$(mktemp -d "$OUTPUT_PARENT/${RELEASE_NAME}.staging.XXXXXX")
mkdir -p "$STAGING_DIR/images" "$STAGING_DIR/docs" "$STAGING_DIR/deploy"

cp -a "$REPO_ROOT/deploy/production" "$STAGING_DIR/deploy/production"
rm -rf "$STAGING_DIR/deploy/production/control-plane/data" \
       "$STAGING_DIR/deploy/production/execution-node/data" \
       "$STAGING_DIR/deploy/production/execution-node/keys" \
       "$STAGING_DIR/deploy/production/migration-export"
find "$STAGING_DIR/deploy/production" -type f -name '.env' -delete

for doc in '部署手册-生产上线.md' '运维手册-Server.md' '运维手册-Admin后台.md'; do
  cp "$REPO_ROOT/docs/$doc" "$STAGING_DIR/docs/$doc"
done
cp "$REPO_ROOT/deploy/production/offline/import-release.sh" "$STAGING_DIR/import-release.sh"
cp "$REPO_ROOT/deploy/production/offline/manifest.schema.json" "$STAGING_DIR/manifest.schema.json"
chmod +x "$STAGING_DIR/import-release.sh"
printf '%s\n' "$VERSION" > "$STAGING_DIR/VERSION"

declare -a IMAGE_TAGS=("$CONTROL_TAG" "$NODE_TAG" "$MYSQL_IMAGE")
declare -a IMAGE_ARCHIVES=("images/beatrice-control-plane-$VERSION.tar" "images/beatrice-execution-node-$VERSION.tar" "images/mysql-8.0.40.tar")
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
  python3 - "$archive" <<'PY' || die "invalid Docker/OCI image archive: ${IMAGE_ARCHIVES[$i]}"
import json, sys, tarfile

with tarfile.open(sys.argv[1], "r:") as archive:
    names = set(archive.getnames())
    metadata_name = "manifest.json" if "manifest.json" in names else "index.json"
    if metadata_name not in names:
        raise SystemExit(1)
    metadata = archive.extractfile(metadata_name)
    if metadata is None:
        raise SystemExit(1)
    json.load(metadata)
PY
done

export RELEASE_VERSION="$VERSION" RELEASE_COMMIT="$COMMIT" RELEASE_DIRTY="$DIRTY" RELEASE_CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export RELEASE_IMAGE_TAGS="$(printf '%s\n' "${IMAGE_TAGS[@]}")"
export RELEASE_IMAGE_ARCHIVES="$(printf '%s\n' "${IMAGE_ARCHIVES[@]}")"
export RELEASE_IMAGE_IDS="$(printf '%s\n' "${IMAGE_IDS[@]}")"
export RELEASE_IMAGE_REPO_DIGESTS="$(printf '%s\n' "${IMAGE_REPO_DIGESTS[@]}")"
python3 - "$STAGING_DIR/manifest.json" <<'PY'
import json, os, sys

tags = os.environ["RELEASE_IMAGE_TAGS"].splitlines()
archives = os.environ["RELEASE_IMAGE_ARCHIVES"].splitlines()
ids = os.environ["RELEASE_IMAGE_IDS"].splitlines()
repo_digests = os.environ["RELEASE_IMAGE_REPO_DIGESTS"].splitlines()
images = []
for tag, archive, image_id, digests in zip(tags, archives, ids, repo_digests):
    images.append({
        "tag": tag,
        "id": image_id,
        "repo_digests": json.loads(digests),
        "archive": archive,
    })
manifest = {
    "version": os.environ["RELEASE_VERSION"],
    "commit": os.environ["RELEASE_COMMIT"],
    "dirty": os.environ["RELEASE_DIRTY"] == "true",
    "created_at": os.environ["RELEASE_CREATED_AT"],
    "images": images,
}
with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as handle:
    json.dump(manifest, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
PY

if find "$STAGING_DIR" \( -type d \( -name data -o -name keys -o -name migration-export \) -o -type f -name '.env' \) -print -quit | grep -q .; then
  die "sensitive runtime path entered release staging directory"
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
