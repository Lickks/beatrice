#!/usr/bin/env bash
# Run the same desktop acceptance cases in a disposable Linux desktop.
set -euo pipefail

if [[ "${1:-}" != --container ]]; then
  launcher=$(realpath -- "$0")
  batch_cases=0
  if [[ "${1:-}" == --checkout ]]; then
    cd -- "${2:?请指定批次的独立产品检出目录}"
    shift 2
    if [[ "$(git rev-parse --show-toplevel)" != "$(pwd -P)" || ! -d acceptance/desktop ]]; then
      echo '请指定批次产品检出的仓库根目录。' >&2
      exit 2
    fi
    cd -P .
    if [[ "${1:-}" == --cases ]]; then batch_cases=1; fi
  else
    cd "$(dirname "$launcher")/../.."
  fi
fi

check_batch_model() {
  node --input-type=module -e '
    const { node, TEAM_MODEL } = await import("./acceptance/desktop/desktop.mjs");
    try {
      const client = await node();
      for (const agent of ["claude-code", "codex"]) {
        const { availableModels = [] } = await client.must("agent_capabilities", { agent });
        if (availableModels.length !== 1 || availableModels[0].id !== TEAM_MODEL) {
          throw new Error(`${agent} 的测试账号目录必须只列出 ${TEAM_MODEL}。`);
        }
      }
      console.log(`227 测试账号可选模型：${TEAM_MODEL}（Claude Code、Codex）。`);
    } catch (error) {
      console.error(`227 批测模型预检失败：${error.message}`);
      process.exitCode = 3;
    }
  '
}

stage_release_ripgrep() {
  local pin cached version_info dest=apps/ripgrep-bin/linux-x64
  pin=$(node -p "require('./tools/ripgrep/latest.json').version")
  cached="/cache/ripgrep/$pin/linux-x64/rg"
  if [[ -x "$cached" ]] && version_info=$("$cached" --version) &&
    [[ $version_info == "ripgrep $pin"$'\n'* || $version_info == "ripgrep $pin ("* ]]; then
    install -D -m 0755 "$cached" "$dest/rg"
    printf '%s\n' "$pin" > "$dest/.version"
  fi
}

run_in_container() {
  if [[ "$1" == --release-unit ]]; then
    cd client
    stage_release_ripgrep
    npm_config_nodedir=/usr/local bun run install:deps
    node scripts/ensure-deps.mjs
    node scripts/ensure-agent-binaries.mjs --kinds=ripgrep --platform=linux-x64
    export ALLOW_FULL=1
    bun run --filter '*' --if-present typecheck 2>&1 | tee /output/client-typecheck.log
    dbus-run-session -- xvfb-run -a bun run test:all 2>&1 | tee /output/client-tests.log
    sed -n '/^Test workspace summary/,$p' /output/client-tests.log > /output/client-summary.txt
    return
  fi
  if [[ "$1" == --package ]]; then
    cd client
    stage_release_ripgrep
    npm_config_nodedir=/usr/local bun run install:deps
    options=()
    if [[ -n ${BEATRICE_RELEASE_VERSION:-} ]]; then options+=(--version "$BEATRICE_RELEASE_VERSION"); fi
    BEATRICE_BUILD_FLAVOR=awb AWB_CONTROL_PLANE_URL="${BEATRICE_RELEASE_CP_URL:-$ACC_CP_URL}" XDT_MIGRATION_BASE_REF=HEAD \
      dbus-run-session -- xvfb-run -a bun run release:package -- --region cn --no-sign "${options[@]}"
    return
  fi
  if [[ "$1" == --prepare ]]; then
    cd client
    npm_config_nodedir=/usr/local bun run install:deps
    node scripts/ensure-deps.mjs
    # AWB 桌面冒烟在服务端跑两个引擎，只校验客户端自己的 SQLite 扩展。
    node scripts/ensure-dev-runtime-assets.mjs --sqlite-vec-only
    bun run --filter desktop build:remote-bundles
    return
  fi
  if [[ "$1" == --release ]]; then
    (run_in_container --prepare)
    export ACC_USER_DATA="$HOME/.config/Beatrice-dev"
  fi
  # Forge 从桌面包目录定位 Electron，Bun 将 Electron 安装在 monorepo 根目录。
  if [[ ! -e client/apps/desktop/node_modules/electron ]]; then
    mkdir -p client/apps/desktop/node_modules
    ln -s ../../../node_modules/electron client/apps/desktop/node_modules/electron
  fi

  export AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL="$ACC_CP_URL"
  export AWB_ACC_NO_BACKGROUND_THROTTLE=1 XDT_DEV_SAFE_STORAGE_BASIC=1
  export ACC_APP_CHECKOUT="$PWD" ACC_CDP_URL=http://127.0.0.1:9222
  export ACC_DEV_LOCK_DIR="$HOME/beatrice-dev.lock"
  # 现有用例按简体中文文案定位。Electron 在 Linux 读 GLib 的首选语言。
  export LANGUAGE=zh_CN:zh
  export DEBUG=vite:deps,vite:deps-scan

  if [[ "$1" == --cases && ${ACC_LINUX_BATCH_CASES:-0} == 1 ]]; then
    check_batch_model || return 3
  fi

  dbus-run-session -- xvfb-run -a -s '-screen 0 1440x1000x24' bash -c '
    cd client
    bun run --filter desktop dev:remote --region=global --isolated=dev --no-sandbox --disable-dev-shm-usage
  ' > /output/desktop.log 2>&1 &
  desktop_pid=$!
  local deadline=$((SECONDS + 600))
  until node --input-type=module -e '
    const targets = await fetch(process.env.ACC_CDP_URL + "/json/list", { signal: AbortSignal.timeout(1000) })
      .then(r => r.json());
    process.exit(targets.some(t => t.type === "page" && /^http:\/\/localhost:\d+\//.test(t.url)) ? 0 : 1);
  ' >/dev/null 2>&1; do
    if ! kill -0 "$desktop_pid" 2>/dev/null || (( SECONDS >= deadline )); then
      echo 'Linux Beatrice-dev 主窗口未就绪，查看 desktop.log。' >&2
      tail -n 60 /output/desktop.log >&2
      return 3
    fi
    sleep 2
  done

  if [[ "$1" == --startup ]]; then
    node --input-type=module -e '
      import { writeFile } from "node:fs/promises";
      const { attach } = await import("./acceptance/desktop/desktop.mjs");
      let browser, page;
      let started = Date.now();
      try {
        ({ browser, page } = await attach());
        started = Date.now();
        await page.getByTestId("login-panel-awb").waitFor({ timeout: 180000 });
        console.log(`AWB 登录表单在等待 ${((Date.now() - started) / 1000).toFixed(1)} 秒后可见。`);
        await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
        await page.screenshot({ path: "/output/login.png" });
      } catch (error) {
        const elapsedMs = Date.now() - started;
        const targets = fetch(process.env.ACC_CDP_URL + "/json/list", { signal: AbortSignal.timeout(5000) })
          .then(response => response.json())
          .then(list => list.map(({ type, url, title }) => ({ type, url, title })));
        const screenshot = page?.screenshot({ path: "/output/startup-failed.png", timeout: 5000 })
          .then(() => "startup-failed.png");
        let timer;
        const renderer = page && Promise.race([
          page.evaluate(() => ({
            url: location.href,
            readyState: document.readyState,
            lang: document.documentElement.lang,
            loginPanel: Boolean(document.querySelector("[data-testid=login-panel-awb]")),
            restoringPanel: Boolean(document.querySelector("[data-testid=login-panel-awb-restoring]")),
          })),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("renderer probe timed out")), 5000); }),
        ]).finally(() => clearTimeout(timer));
        const diagnostics = await Promise.allSettled([targets, renderer, screenshot]);
        const [pageTargets, rendererState, screenshotResult] = diagnostics.map(result =>
          result.status === "fulfilled" ? (result.value ?? null) : { error: result.reason?.message });
        await writeFile("/output/startup-failed.json", JSON.stringify({
          elapsedMs, error: error.message, pageTargets, rendererState,
          screenshot: screenshotResult,
        }, null, 2) + "\n").catch(failure => console.error(failure.message));
        throw error;
      } finally {
        await browser?.close().catch(failure => console.error(failure.message));
      }
    '
    echo 'Linux Beatrice-dev 登录页已就绪。'
    return
  fi

  if [[ "$1" == --cases ]]; then
    shift
    export ACC_REPORT_PATH=/output/report.xml
    bash acceptance/ci/desktop_test.sh "$@"
    return
  fi
  if [[ "$1" == --release ]]; then
    export ACC_WEEKLY=1
    unset ACC_CASE
    # The collaboration file intentionally accepts one case and variant per run.
    local matrix=acceptance/desktop/collabcomplete.test.mjs rc=0 file id engine project
    local files=()
    for file in acceptance/desktop/*.test.mjs; do
      [[ "$file" == "$matrix" ]] || files+=("$file")
    done
    ACC_REPORT_PATH=/output/desktop.xml bash acceptance/ci/desktop_test.sh "${files[@]}" || rc=$?
    if (( rc == 3 )); then return "$rc"; fi
    for id in D-1947 D-1948 D-1949 D-1950; do
      for engine in Claude Codex; do
        for project in AWB SSH; do
          ACC_REPORT_PATH="/output/$id-$engine-$project.xml" ACC_CASE=$id ACC_COLLAB_ENGINE=$engine \
            ACC_COLLAB_PROJECT=$project bash acceptance/ci/desktop_test.sh "$matrix" || rc=$?
          if (( rc == 3 )); then return "$rc"; fi
        done
      done
    done
    return "$rc"
  fi

  # D-09 的 SSH 项目变体是现有周档。冒烟只跑 AWB 项目里的两个引擎。
  export ACC_WEEKLY=0 ACC_CASE='(D-01|D-09|D-1362)'
  export ACC_REPORT_PATH=/output/report.xml
  bash acceptance/ci/desktop_test.sh acceptance/desktop/{chat,teamshell,zz-login}.test.mjs
}

if [[ "${1:-}" == --container ]]; then
  trap '
    if [[ -n "${desktop_pid:-}" ]]; then kill "$desktop_pid" 2>/dev/null || true; fi
    if [[ -r /sys/fs/cgroup/memory.peak ]]; then cat /sys/fs/cgroup/memory.peak > /output/memory-peak-bytes; fi
    if [[ -r /sys/fs/cgroup/memory.swap.peak ]]; then cat /sys/fs/cgroup/memory.swap.peak > /output/swap-peak-bytes; fi
    if [[ -r /sys/fs/cgroup/memory.events ]]; then cat /sys/fs/cgroup/memory.events > /output/memory-events; fi
  ' EXIT
  shift
  run_in_container "$@"
  exit
fi

mode=${1:-run}
case "$mode" in
  --cases)
    shift
    (( $# > 0 )) || { echo '请指定本批桌面用例文件' >&2; exit 2; }
    for file in "$@"; do
      [[ "$file" =~ ^acceptance/desktop/[[:alnum:]_.-]+\.test\.mjs$ && -f "$file" ]] || exit 2
    done ;;
  --release) [[ ${ACC_RELEASE_LOCKS_HELD:-} == 1 && -d ${ACC_LINUX_RELEASE_OUTPUT:-} ]] || exit 2 ;;
  --package|--prepare|--startup|--release-unit|run) ;;
  *) echo '用法：bash linux_desktop_smoke.sh [--checkout <产品检出>] [--prepare|--startup|--package|--cases <用例>]' >&2; exit 2 ;;
esac

# 独立检出可缓存 workspace 依赖。不要让 lab 部署在试跑时切换这份源码。
if [[ "$PWD" == "$(realpath -m "$HOME/beatrice-lab/repo")" ]]; then
  echo '请在独立的 Linux 桌面验收检出里运行。' >&2
  exit 2
fi
if [[ "$(uname -m)" != x86_64 ]]; then
  echo 'Linux 桌面验收目前使用仓库里的 x86_64 原生模块。' >&2
  exit 2
fi

locks="$HOME/.beatrice-locks"
mkdir -p "$locks"
if [[ "$mode" != --release ]]; then
  exec 8>>"$locks/linux-desktop.lock"
  if ! flock -n 8; then
    printf '等待 linux-desktop，占用者：%s\n' "$(cat "$locks/linux-desktop.owner" 2>/dev/null || echo 未登记)"
    flock -w "${ACC_LOCK_WAIT:-1800}" 8 || { echo 'Linux 桌面验收正在运行，本次没跑。' >&2; exit 75; }
  fi
  printf '%s\n' "${ACC_LOCK_OWNER:-Linux 桌面冒烟}" > "$locks/linux-desktop.owner"
  trap 'rm -f "$locks/linux-desktop.owner"' EXIT
fi

# 同一把桌面锁在手，先释放开发自测留用的窗口，再为本轮构建或验包腾出内存。
warm_name=beatrice-selftest-$(id -u)
if docker container inspect "$warm_name" >/dev/null 2>&1; then docker rm -f "$warm_name" >/dev/null; fi

image=beatrice-desktop-linux:acceptance
build_args=()
if [[ "$mode" == --release-unit ]]; then
  # 与开发工作区的单测运行时一致，避免 Node 24 与 happy-dom 的 AbortSignal 交叉校验。
  image=beatrice-desktop-linux:release-unit
  build_args+=(--build-arg NODE_BASE_IMAGE=node:22-bookworm-slim)
fi
if [[ "$mode" == --prepare || "$mode" == --package || "$mode" == --release || "$mode" == --release-unit ]]; then
  docker build "${build_args[@]}" --build-arg "NPM_REGISTRY=${npm_config_registry:-https://registry.npmjs.org}" \
    -t "$image" - < acceptance/ci/Dockerfile.linux-desktop
fi

cp_url=${ACC_CP_URL:-http://10.0.9.227:8787}
if [[ "$mode" == run || "$mode" == --cases ]]; then
  exec 9>>"$locks/lab.lock"
  if ! flock -n 9; then
    echo "lab 正被占用：$(cat "$locks/lab.owner" 2>/dev/null || echo 未知)" >&2
    flock -w "${ACC_LOCK_WAIT:-1800}" 9 || { echo 'lab 一直被占用，本次没跑。' >&2; exit 75; }
  fi
  client_commit=$(git rev-parse HEAD)
  lab_commit=$(git -C "$HOME/beatrice-lab/repo" rev-parse HEAD 2>/dev/null || echo 未知)
  echo "客户端 $client_commit，lab $lab_commit"
  if [[ "$client_commit" != "$lab_commit" ]]; then
    echo '请先将 lab 部署到本次客户端的提交。' >&2
    exit 3
  fi
  echo "${ACC_LOCK_OWNER:-Linux 桌面冒烟}（$(date '+%m-%d %H:%M') 起）" > "$locks/lab.owner"
  trap 'rm -f "$locks/lab.owner" "$locks/linux-desktop.owner"' EXIT
elif [[ "$mode" == --startup ]]; then
  cp_url=http://127.0.0.1:1
elif [[ "$mode" == --release ]]; then
  [[ "$(git rev-parse HEAD)" == "$(git -C "$HOME/beatrice-lab/repo" rev-parse HEAD)" ]] || exit 3
fi

state="${ACC_LINUX_STATE_DIR:-$HOME/beatrice-desktop-linux}"
reports="${ACC_LINUX_REPORT_DIR:-$state/runs}"
mkdir -p "$state/cache/electron-gyp" "$reports"
if [[ "$mode" == --release ]]; then
  out=$ACC_LINUX_RELEASE_OUTPUT
else
  out=$(mktemp -d "$reports/$(date '+%Y%m%d-%H%M%S').XXXXXX")
fi
echo "Linux 桌面日志和报告 $out"
args=(--rm --init --user "$(id -u):$(id -g)" --shm-size 256m
  -v "$PWD:/workspace" -v "$out:/output" -v "$state/cache:/cache"
  -v "$launcher:/run/beatrice-desktop-smoke.sh:ro"
  -v "$state/cache/electron-gyp:/tmp/.electron-gyp"
  -w /workspace -e HOME=/tmp -e XDG_CACHE_HOME=/cache -e BUN_INSTALL_CACHE_DIR=/cache/bun
  -e CI -e BEATRICE_RELEASE_VERSION -e BEATRICE_RELEASE_CP_URL -e BEATRICE_PUBLIC_BUILD -e npm_config_registry -e npm_config_cache=/cache/npm -e ELECTRON_MIRROR
  -e "ACC_CP_URL=$cp_url" -e ACC_USER -e ACC_PASSWORD -e ACC_ADMIN_TOKEN -e ACC_TEAM_MODEL)
if [[ "$mode" != --cases ]]; then set --; fi
if (( batch_cases )); then
  args+=(-e ACC_LINUX_BATCH_CASES=1)
fi
# 内外层使用同一份启动脚本，产品代码和用例从批次检出读取。
docker run "${args[@]}" -e ACC_CASE "$image" bash /run/beatrice-desktop-smoke.sh --container "$mode" "$@"
