#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

version=${BEATRICE_RELEASE_VERSION:?}
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
[[ "$(git rev-parse HEAD)" == "${BEATRICE_RELEASE_SHA:?}" && "$CI_COMMIT_SHA" == "$BEATRICE_RELEASE_SHA" &&
   "$CI_COMMIT_TAG" == "beatrice-release-candidate-$BEATRICE_RELEASE_SHA" ]]
export npm_config_registry=${npm_config_registry:-http://10.0.9.226:4873}
export ELECTRON_MIRROR=${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
logdir="$PWD/release-ci"
mkdir -p "$logdir"
case "${1:-}" in
  preflight)
    docker info >/dev/null
    command -v bun
    key=${AWB_RELEASE_SIGNING_KEY:-$HOME/.config/beatrice/release-signing.key}
    [[ "$(openssl pkey -in "$key" -pubout)" == "$(cat deploy/release-signing.pub)" ]]
    ;;
  client-tests)
    ACC_LINUX_REPORT_DIR="$logdir" bash acceptance/ci/linux_desktop_smoke.sh --release-unit
    ;;
  server-tests)
    image=beatrice-execution-node:lab
    mysql_name="beatrice-release-test-mysql-$CI_JOB_ID"
    export MYSQL_ROOT_PASSWORD=$(openssl rand -hex 16)
    export AWB_MYSQL_PASSWORD=$(openssl rand -hex 16)
    export AWB_MYSQL_USER=awb AWB_MYSQL_HOST=127.0.0.1
    cleanup_mysql() {
      docker rm -fv "$mysql_name" >/dev/null 2>&1 || true
    }
    trap cleanup_mysql EXIT
    docker run -d --name "$mysql_name" -p 127.0.0.1::3306 \
      -e MYSQL_ROOT_PASSWORD -e MYSQL_ROOT_HOST=% mysql:8.0 >/dev/null
    mysql_root() {
      docker exec -i "$mysql_name" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -h127.0.0.1 -uroot "$@"' _ "$@"
    }
    for _ in {1..90}; do
      if mysql_root -e 'SELECT 1' >/dev/null 2>&1; then break; fi
      sleep 2
    done
    mysql_root -e "CREATE USER 'awb'@'%' IDENTIFIED BY '$AWB_MYSQL_PASSWORD';
                   GRANT ALL ON \`awb_test_%\`.* TO 'awb'@'%';"
    export AWB_MYSQL_PORT
    AWB_MYSQL_PORT=$(docker port "$mysql_name" 3306/tcp | cut -d: -f2)
    chmod -R a+rX server
    docker run --rm --network host --user 0:0 --cap-add SYS_ADMIN \
      --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
      -v "$PWD:/src" -w /src/server \
      -e MYSQL_ROOT_PASSWORD -e AWB_MYSQL_USER -e AWB_MYSQL_PASSWORD -e AWB_MYSQL_HOST -e AWB_MYSQL_PORT \
      -e PYTHONDONTWRITEBYTECODE=1 -e "AWB_MYSQL_TEST_DATABASE=awb_test_release_$CI_JOB_ID" \
      --entrypoint sh "$image" \
      -c 'set -e
        pip install -q -r requirements-dev.txt
        ALLOW_FULL=1 python -m pytest -q -p no:cacheprovider -rfEs --junitxml=/src/release-ci/server.xml
        runuser -u awb -- env ALLOW_FULL=1 python -m pytest -q -p no:cacheprovider \
          tests/test_operator_fs.py::test_read_permission_denied \
          tests/test_operator_fs.py::test_put_into_readonly_dir_fails \
          --junitxml=/tmp/beatrice-server-user.xml
        cp /tmp/beatrice-server-user.xml /src/release-ci/server-user.xml
        useradd -M -u 30002 -s /bin/false awb_release_smoke
        AWB_ROLE=control-plane ALLOW_FULL=1 python -m pytest -q -p no:cacheprovider -rfEs \
          tests/test_isolation.py::test_daemon_survives_the_thread_that_spawned_it \
          --junitxml=/src/release-ci/server-bwrap.xml'
    ;;
  e2e)
    export ACC_RELEASE_REPORT_DIR="$logdir/e2e"
    args=()
    if [[ ${BEATRICE_RELEASE_REQUIRE_WINDOWS:-0} == 1 ]]; then args+=(--require-windows); fi
    bash acceptance/ci/release_e2e.sh "$BEATRICE_RELEASE_SHA" "${args[@]}"
    ;;
  linux)
    bash acceptance/ci/linux_desktop_smoke.sh --package
    dir="client/release/$version/client/linux-x64"
    files=("$dir/"*.deb "$dir/"*.tar.gz "$dir/build-info.json")
    ;;
  server)
    export AWB_BUILD_DEBIAN_MIRROR=${AWB_BUILD_DEBIAN_MIRROR:-https://mirrors.ustc.edu.cn}
    export AWB_BUILD_PYTHON_INDEX=${AWB_BUILD_PYTHON_INDEX:-https://mirrors.aliyun.com/pypi/simple/}
    export AWB_BUILD_NPM_REGISTRY=${AWB_BUILD_NPM_REGISTRY:-$npm_config_registry}
    if [[ -f $HOME/beatrice-obscura-release/obscura.tar.gz ]]; then
      export AWB_BUILD_OBSCURA_DIR="$HOME/beatrice-obscura-release"
    fi
    bash deploy/production/offline/export-release.sh --tar "$version"
    base="release/$version/server/beatrice-release-$version"
    (cd "$base" && sha256sum --check SHA256SUMS)
    archive="images/beatrice-execution-node-$version.tar"
    printf 'beatrice-execution-node:%s\n%s\n' "$version" "$(sha256sum "$base/$archive" | cut -d' ' -f1)" > "$logdir/signed-message"
    base64 -d "$base/$archive.sig" > "$logdir/node.sig"
    openssl pkeyutl -verify -pubin -inkey deploy/release-signing.pub -rawin \
      -in "$logdir/signed-message" -sigfile "$logdir/node.sig"
    sha256sum "$base.tar.gz" | awk '{print $1}' > "$logdir/beatrice-release-$version.tar.gz.sha256"
    if [[ ${BEATRICE_RELEASE_REHEARSE_UPGRADE:-0} == 1 ]]; then
      bash scripts/release/lab-upgrade.sh "$base.tar.gz" "$BEATRICE_RELEASE_SERVER_BASE" \
        "$BEATRICE_RELEASE_PREVIOUS_SERVER_VERSION" "$version" 2>&1 | tee "$logdir/lab-upgrade.log"
    fi
    files=("$base.tar.gz" "$base/manifest.json" "$logdir/beatrice-release-$version.tar.gz.sha256")
    ;;
  *) exit 2 ;;
esac
for file in "${files[@]}"; do
  curl --fail-with-body --silent --show-error --retry 3 --output /dev/null \
    --header "JOB-TOKEN: $CI_JOB_TOKEN" --upload-file "$file" \
    "$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/beatrice-release/$CI_JOB_ID/$(basename "$file")"
done
