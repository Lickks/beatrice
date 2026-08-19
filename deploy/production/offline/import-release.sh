#!/usr/bin/env bash
set -euo pipefail

usage() { printf 'Usage: %s --role mysql|control-plane|execution-node RELEASE_DIRECTORY\n' "${0##*/}"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
require_command() { command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"; }

(($# == 3)) && [[ $1 == --role ]] || { usage >&2; exit 2; }
ROLE=$2
case "$ROLE" in
  mysql) TAG_PREFIX='mysql:' ;;
  control-plane) TAG_PREFIX='beatrice-control-plane:' ;;
  execution-node) TAG_PREFIX='beatrice-execution-node:' ;;
  *) die "invalid role: $ROLE" ;;
esac
require_command sha256sum
require_command python3
require_command docker

RELEASE_DIR=$(cd "$3" 2>/dev/null && pwd -P) || die "release directory not found: $3"
[[ -f $RELEASE_DIR/SHA256SUMS ]] || die "missing SHA256SUMS"
[[ -f $RELEASE_DIR/manifest.json ]] || die "missing manifest.json"
[[ -f $RELEASE_DIR/VERSION ]] || die "missing VERSION"

printf 'Verifying release checksums...\n'
(cd "$RELEASE_DIR" && sha256sum -c SHA256SUMS)

RECORDS_FILE=$(mktemp)
trap 'rm -f "$RECORDS_FILE"' EXIT
if command -v cygpath >/dev/null 2>&1; then
  require_command node
  NODE_RELEASE_DIR=$(cygpath -w "$RELEASE_DIR")
  node - "$NODE_RELEASE_DIR" "$TAG_PREFIX" > "$RECORDS_FILE" <<'JS'
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2]);
const tagPrefix = process.argv[3];
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const required = ['version', 'commit', 'dirty', 'created_at', 'images'];
if (!required.every((key) => key in manifest) || !Array.isArray(manifest.images) || manifest.images.length === 0) {
  throw new Error('invalid manifest structure');
}
if (fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim() !== manifest.version) {
  throw new Error('VERSION does not match manifest');
}
for (const image of manifest.images) {
  if (!['tag', 'id', 'repo_digests', 'archive'].every((key) => key in image)) throw new Error('invalid image record');
  const archive = image.archive;
  if (path.isAbsolute(archive) || archive.split('/').includes('..')) throw new Error(`unsafe archive path: ${archive}`);
  const archivePath = path.resolve(root, ...archive.split('/'));
  if (!archivePath.startsWith(`${root}${path.sep}`) || !fs.statSync(archivePath).isFile()) throw new Error(`image archive missing: ${archive}`);
  if ([image.tag, image.id, archive].some((value) => /[\t\r\n]/.test(String(value)))) throw new Error('invalid control character in image record');
  if (image.tag.startsWith(tagPrefix)) process.stdout.write(`${image.tag}\t${image.id}\t${archive}\n`);
}
JS
else
  python3 - "$RELEASE_DIR" "$TAG_PREFIX" > "$RECORDS_FILE" <<'PY'
import json, os, pathlib, sys

root = pathlib.Path(sys.argv[1]).resolve()
tag_prefix = sys.argv[2]
with (root / "manifest.json").open(encoding="utf-8") as handle:
    manifest = json.load(handle)
required = {"version", "commit", "dirty", "created_at", "images"}
if not required.issubset(manifest) or not isinstance(manifest["images"], list) or not manifest["images"]:
    raise SystemExit("invalid manifest structure")
if (root / "VERSION").read_text(encoding="utf-8").strip() != manifest["version"]:
    raise SystemExit("VERSION does not match manifest")
for image in manifest["images"]:
    if not {"tag", "id", "repo_digests", "archive"}.issubset(image):
        raise SystemExit("invalid image record")
    archive = image["archive"]
    if os.path.isabs(archive) or ".." in pathlib.PurePosixPath(archive).parts:
        raise SystemExit(f"unsafe archive path: {archive}")
    path = (root / archive).resolve()
    if root not in path.parents or not path.is_file():
        raise SystemExit(f"image archive missing: {archive}")
    if any("\t" in str(image[key]) or "\n" in str(image[key]) for key in ("tag", "id", "archive")):
        raise SystemExit("invalid control character in image record")
    if image["tag"].startswith(tag_prefix):
        print(f'{image["tag"]}\t{image["id"]}\t{archive}')
PY
fi
mapfile -t IMAGE_RECORDS < "$RECORDS_FILE"
((${#IMAGE_RECORDS[@]} == 1)) || die "manifest must contain exactly one image for role $ROLE"

for record in "${IMAGE_RECORDS[@]}"; do
  IFS=$'\t' read -r tag expected_id archive <<< "$record"
  printf 'Loading %s from %s...\n' "$tag" "$archive"
  docker load -i "$RELEASE_DIR/$archive"
done

for record in "${IMAGE_RECORDS[@]}"; do
  IFS=$'\t' read -r tag expected_id archive <<< "$record"
  actual_id=$(docker image inspect --format '{{.Id}}' "$tag") || die "loaded image tag not found: $tag"
  [[ $actual_id == "$expected_id" ]] || die "image ID mismatch for $tag: expected $expected_id, got $actual_id"
done

printf 'Imported and verified %d images from %s\n' "${#IMAGE_RECORDS[@]}" "$RELEASE_DIR"
