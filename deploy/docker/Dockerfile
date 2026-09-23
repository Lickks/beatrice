# Beatrice multi-node images
#
# Control Plane:
#   docker build --target control-plane -t beatrice-control-plane .
# Execution Node:
#   docker build --target execution-node -t beatrice-execution-node .

ARG BASE_IMAGE=python:3.11-slim-bookworm
ARG NODE_BASE_IMAGE=node:22-bookworm-slim
# Admin UI 用 bun 装依赖与构建。基础镜像里没有 bun，从 npm registry 装
# @oven/bun-linux-x64 比 curl install.sh 更可控（不依赖 GitHub 可达性，
# 走的是与其它依赖同一个 registry）。
ARG BUN_VERSION=1.3.14

FROM ${NODE_BASE_IMAGE} AS admin-ui-build
ARG BUN_VERSION
WORKDIR /opt/awb/admin-ui
RUN npm install -g bun@${BUN_VERSION}
COPY server/control-plane/frontend/package.json server/control-plane/frontend/bun.lock ./
RUN bun install --frozen-lockfile
COPY server/control-plane/frontend/ ./
RUN bun run build -- --outDir /opt/awb/admin-ui/dist --emptyOutDir \
    && test -f /opt/awb/admin-ui/dist/index.html

# 执行节点的五个 Node bundle（cc-mgr、beatrice-ssh + file-service、beatrice-helper、
# beatrice-mcp-proxy）源码在 client/ 的 bun workspace 里，在镜像里编，构建机不用
# 装 client 依赖、也不用事先备好 dist。
#
# 先只取 workspace 清单（bun --frozen-lockfile 要全部 package.json 才能校验
# lockfile），让「装依赖」这层只在清单变了时重跑；改源码只重跑下面的编译。
FROM ${NODE_BASE_IMAGE} AS maker-manifests
WORKDIR /src
COPY client/package.json client/bun.lock client/bunfig.toml ./
COPY client/dependency-patches ./dependency-patches
COPY client/apps/desktop/package.json ./apps/desktop/package.json
COPY client/packages ./packages
RUN find packages -type f ! -name package.json -delete

FROM ${NODE_BASE_IMAGE} AS maker-bundles-build
ARG BUN_VERSION
WORKDIR /opt/awb/client
RUN npm install -g bun@${BUN_VERSION}
COPY --from=maker-manifests /src ./
RUN bun install --frozen-lockfile --ignore-scripts \
      --filter @cindy/maker-cc-manager \
      --filter @cindy/maker-beatrice-ssh \
      --filter @cindy/maker-beatrice-helper \
      --filter @cindy/maker-beatrice-mcp-proxy
# 四个包加上它们源码级引用的 workspace 包。
COPY client/packages/maker-shared ./packages/maker-shared
COPY client/packages/file-browser-core ./packages/file-browser-core
COPY client/packages/lizi-mcps ./packages/lizi-mcps
COPY client/packages/maker-cc-manager ./packages/maker-cc-manager
COPY client/packages/maker-beatrice-ssh ./packages/maker-beatrice-ssh
COPY client/packages/maker-beatrice-helper ./packages/maker-beatrice-helper
COPY client/packages/maker-beatrice-mcp-proxy ./packages/maker-beatrice-mcp-proxy
RUN for p in maker-cc-manager maker-beatrice-ssh maker-beatrice-helper maker-beatrice-mcp-proxy; do \
      (cd packages/$p && node build.mjs) || exit 1; \
    done

FROM ${BASE_IMAGE} AS python-base

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    AWB_DATA_DIR=/data \
    PYTHONPATH=/opt/awb/server/shared:/opt/awb/server/control-plane:/opt/awb/server/execution-node

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates curl gosu \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /opt/awb \
    && useradd -m -u 1000 -s /bin/bash awb \
    && chown -R awb:awb /data /opt/awb

WORKDIR /opt/awb
COPY server/requirements.txt /opt/awb/server/requirements.txt
RUN pip install --no-cache-dir -r /opt/awb/server/requirements.txt
COPY server/shared/awb_common /opt/awb/server/shared/awb_common
# 沙箱包装脚本的 shebang 容不下 CRLF（内核会去找 "sh\r"），
# 无论构建机的 git 怎么配置都在这里兜一道。
# 这些包装脚本会被 bwrap 只读绑定到 /opt/awb/libexec 并由 operator 身份执行 /
# source（见 awb_common/isolation.py），必须全员可读可执行；Windows 检出经 tar
# 传到远程会带出 750 这类 mode，构建期统一归一化，不依赖构建机的文件权限。
RUN sed -i 's/\r$//' /opt/awb/server/shared/awb_common/libexec/*.sh \
    && chmod 0755 /opt/awb/server/shared/awb_common/libexec \
    && chmod 0755 /opt/awb/server/shared/awb_common/libexec/*
COPY deploy/docker/entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh \
    && chmod +x /entrypoint.sh \
    && chown -R awb:awb /opt/awb

FROM python-base AS control-plane
ENV AWB_ROLE=control-plane
COPY server/control-plane/awb_cp /opt/awb/server/control-plane/awb_cp
COPY --from=admin-ui-build /opt/awb/admin-ui/dist /opt/awb/server/control-plane/awb_cp/static/admin
RUN test -f /opt/awb/server/control-plane/awb_cp/static/admin/index.html \
    && chown -R awb:awb /opt/awb/server
EXPOSE 8788
USER root
ENTRYPOINT ["/entrypoint.sh"]

FROM ${NODE_BASE_IMAGE} AS node-runtime

FROM python-base AS execution-node

ENV AWB_ROLE=execution-node \
    AWB_ENGINE=demo \
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1

# ripgrep backs fs_grep (the file tree's search box); fd-find backs fs_tree
# (the file tree's directory walk). Without either, the matching RPC raises
# fs_grep_unavailable / fs_tree_unavailable — there is no fallback.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         git procps sudo bubblewrap util-linux ripgrep fd-find \
    && rm -rf /var/lib/apt/lists/* \
    && rg --version \
    && fdfind --version \
    && echo 'awb ALL=(awb_*) NOPASSWD: ALL' > /etc/sudoers.d/awb-server \
    && chmod 0440 /etc/sudoers.d/awb-server

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -sf ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && node -v \
    && npm -v

ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG CLAUDE_CODE_VERSION=2.1.280
RUN npm config set registry "$NPM_REGISTRY" \
    && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && claude --version

# codex standalone from the official installer (GitHub release tarball), NOT
# the npm @openai/codex package — that package does not produce the managed
# standalone layout codex-rs's managed_install.rs checks for at this exact
# path. Version/sha256 pinned here should track client/tools/codex/latest.json
# (the desktop's own pin); keep both in sync when bumping.
ARG CODEX_VERSION=0.145.0
ARG CODEX_SHA256=bfaf13c9ba34f2ad764e4a916c49cf7177aeba329cf0f719e2227566fc8d662a
# 网络受限环境（远程测试机等，拉 GitHub release 只有 ~200KB/s）可把预下好的
# 同名 tarball 放到 deploy/docker/vendor/ 下跳过下载，见
# docs/guides/开发手册-远程测试机.md。该目录不进 git；sha256 照跑，放错版本会
# 构建失败而不是静默用错二进制。
COPY deploy/docker/vendor /tmp/codex-vendor
RUN mkdir -p /opt/awb/codex/packages/standalone/current \
    && if [ -f /tmp/codex-vendor/codex-x86_64-unknown-linux-musl.tar.gz ]; then \
         echo "using vendored codex tarball"; \
         mv /tmp/codex-vendor/codex-x86_64-unknown-linux-musl.tar.gz /tmp/codex.tar.gz; \
       else \
         echo "downloading codex tarball from GitHub"; \
         curl -fsSL -o /tmp/codex.tar.gz \
              "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-x86_64-unknown-linux-musl.tar.gz"; \
       fi \
    && echo "${CODEX_SHA256}  /tmp/codex.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/codex.tar.gz -C /opt/awb/codex/packages/standalone/current \
    && mv /opt/awb/codex/packages/standalone/current/codex-x86_64-unknown-linux-musl \
          /opt/awb/codex/packages/standalone/current/codex \
    && chmod +x /opt/awb/codex/packages/standalone/current/codex \
    && rm -rf /tmp/codex.tar.gz /tmp/codex-vendor \
    && /opt/awb/codex/packages/standalone/current/codex --version

COPY --from=maker-bundles-build /opt/awb/client/packages/maker-cc-manager/dist/cc-mgr.mjs /opt/awb/cc-mgr/cc-mgr.mjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-beatrice-ssh/dist/beatrice-ssh.cjs /opt/awb/cc-mgr/beatrice-ssh.cjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-beatrice-ssh/dist/file-service.mjs /opt/awb/cc-mgr/file-service.mjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-beatrice-helper/dist/beatrice-helper.cjs /opt/awb/cc-mgr/beatrice-helper.cjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-beatrice-mcp-proxy/dist/beatrice-mcp-proxy.cjs /opt/awb/cc-mgr/beatrice-mcp-proxy.cjs
COPY server/execution-node/awb_node /opt/awb/server/execution-node/awb_node
COPY server/execution-node/cli /opt/awb/control
# 这批 bundle 是以 operator 身份（awb_marcus 这类，既非属主也不在 awb 组）用
# `node <file>` 读的，读不到就 EACCES 退出、Claude/SSH 会话全都起不来。下面的自检
# 以 root 跑，root 读得动 0640，拦不住，所以权限在这里钉死。
RUN chmod 0755 /opt/awb/cc-mgr \
    && chmod 0644 /opt/awb/cc-mgr/* \
    && node /opt/awb/cc-mgr/cc-mgr.mjs --version \
    && node /opt/awb/cc-mgr/beatrice-ssh.cjs --version \
    && node /opt/awb/cc-mgr/file-service.mjs --version \
    && node /opt/awb/cc-mgr/beatrice-helper.cjs --version \
    && node /opt/awb/cc-mgr/beatrice-mcp-proxy.cjs --version \
    && chown -R awb:awb /opt/awb

EXPOSE 8788
USER root
ENTRYPOINT ["/entrypoint.sh"]
