# AWB Server on Linux: tmux carrier + real Claude Code CLI + Admin UI
# Build: docker compose -f deploy/docker/docker-compose.yml build

# --- Admin UI build ---
FROM node:22-bookworm AS admin-build
WORKDIR /src/admin-ui
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY admin-ui/package.json admin-ui/package-lock.json* ./
RUN npm config set registry "$NPM_REGISTRY" \
    && npm install
COPY admin-ui/ ./
RUN npm run build

# --- Runtime ---
FROM python:3.11-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    AWB_ENGINE=claude-tmux \
    AWB_CLAUDE_BIN=/usr/local/bin/claude \
    AWB_TMUX_LOG_DIR=/var/log/awb-tmux \
    AWB_DATA_DIR=/data \
    # Gateway model name is not a stock Claude model id — allow unknown window.
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         tmux bash ca-certificates curl git procps gosu \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/log/awb-tmux /data /opt/awb \
    && useradd -m -u 1000 -s /bin/bash awb \
    && chown -R awb:awb /data /var/log/awb-tmux /opt/awb

# Node 22 LTS — use NodeSource if reachable; else Debian nodejs (may be older)
RUN set -eux; \
    if curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; then \
      apt-get install -y --no-install-recommends nodejs; \
    else \
      apt-get update && apt-get install -y --no-install-recommends nodejs npm; \
    fi; \
    rm -rf /var/lib/apt/lists/*; \
    node -v; npm -v

# Real Claude Code CLI (npm registry; use mirror if needed via build-arg)
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry "$NPM_REGISTRY" \
    && npm install -g @anthropic-ai/claude-code \
    && which claude \
    && claude --version || true

WORKDIR /opt/awb

COPY server/requirements.txt /opt/awb/server/requirements.txt
RUN pip install --no-cache-dir -r /opt/awb/server/requirements.txt

# Original remote Claude path: cc-mgr daemon (Node Claude SDK). The bundle is
# prebuilt by `pnpm --filter @cindy/maker-cc-manager run bundle` (also run by
# desktop build-remote-bundles.mjs). It bundles the SDK, so the image only needs
# node + the Claude CLI (both already installed above).
COPY client/packages/maker-cc-manager/dist/cc-mgr.mjs /opt/awb/cc-mgr/cc-mgr.mjs
RUN node /opt/awb/cc-mgr/cc-mgr.mjs --version

COPY server/awb_server /opt/awb/server/awb_server
COPY --from=admin-build /src/server/awb_server/static/admin /opt/awb/server/awb_server/static/admin
COPY control /opt/awb/control
COPY deploy/docker/entrypoint.sh /entrypoint.sh

RUN sed -i 's/\r$//' /entrypoint.sh \
    && chmod +x /entrypoint.sh \
    && chown -R awb:awb /opt/awb \
    && python -c "import sys; sys.path.insert(0,'/opt/awb/server'); import awb_server"

ENV PYTHONPATH=/opt/awb/server
EXPOSE 8788
# entrypoint starts as root only to fix volume ownership, then drops to awb
USER root
ENTRYPOINT ["/entrypoint.sh"]
