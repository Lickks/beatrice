# Beatrice multi-node images
#
# Control Plane:
#   docker build --target control-plane -t beatrice-control-plane .
# Execution Node:
#   docker build --target execution-node -t beatrice-execution-node .

ARG BASE_IMAGE=python:3.11-slim-bookworm
ARG NODE_BASE_IMAGE=node:22-bookworm-slim

FROM ${NODE_BASE_IMAGE} AS admin-ui-build
WORKDIR /opt/awb/admin-ui
COPY server/control-plane/frontend/package.json server/control-plane/frontend/package-lock.json ./
RUN npm ci
COPY server/control-plane/frontend/ ./
RUN npm run build -- --outDir /opt/awb/admin-ui/dist --emptyOutDir \
    && test -f /opt/awb/admin-ui/dist/index.html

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
RUN sed -i 's/\r$//' /opt/awb/server/shared/awb_common/libexec/*.sh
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
    AWB_CLAUDE_BIN=claude \
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1

# ripgrep backs fs_grep (the file tree's search box); without it the RPC
# returns fs_grep_unavailable and search stops working — there is no fallback.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         git procps sudo bubblewrap util-linux ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && rg --version \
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
RUN npm config set registry "$NPM_REGISTRY" \
    && npm install -g @anthropic-ai/claude-code \
    && claude --version

COPY client/packages/maker-cc-manager/dist/cc-mgr.mjs /opt/awb/cc-mgr/cc-mgr.mjs
COPY client/packages/maker-beatrice-ssh/dist/beatrice-ssh.cjs /opt/awb/cc-mgr/beatrice-ssh.cjs
COPY client/packages/maker-beatrice-helper/dist/beatrice-helper.cjs /opt/awb/cc-mgr/beatrice-helper.cjs
COPY client/packages/maker-beatrice-mcp-proxy/dist/beatrice-mcp-proxy.cjs /opt/awb/cc-mgr/beatrice-mcp-proxy.cjs
COPY server/execution-node/awb_node /opt/awb/server/execution-node/awb_node
COPY server/execution-node/cli /opt/awb/control
RUN node /opt/awb/cc-mgr/cc-mgr.mjs --version \
    && node /opt/awb/cc-mgr/beatrice-ssh.cjs --version \
    && node /opt/awb/cc-mgr/beatrice-helper.cjs --version \
    && node /opt/awb/cc-mgr/beatrice-mcp-proxy.cjs --version \
    && chown -R awb:awb /opt/awb

EXPOSE 8788
USER root
ENTRYPOINT ["/entrypoint.sh"]
