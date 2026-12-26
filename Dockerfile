# PiBop container: MCP over streamable HTTP (8788) + OpenAI-compatible model endpoint (8787).
# The Mistral API key is NOT baked in: add it through the /admin HTTP interface (or the
# secrets file mounted from appdata). See README.md.

FROM node:22-bookworm-slim

# Runtime deps for Mistral Vibe (git/ripgrep are used by Vibe's own tools) + uv for installing it.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \
    && rm -rf /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/

# Install Mistral Vibe (provides `vibe` and `vibe-acp`). Keep the tool env world-readable in /opt/uv.
ENV UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_TOOL_DIR=/opt/uv/tools \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    UV_PYTHON_PREFERENCE=only-managed
RUN uv tool install --python 3.14 mistral-vibe \
    && command -v vibe-acp \
    && chmod -R a+rX /opt/uv

WORKDIR /app
COPY package.json README.md LICENSE-MIT LICENSE-APACHE ./
COPY bin ./bin
COPY src ./src

ENV VIBE_ACP_EXE=/usr/local/bin/vibe-acp \
    VIBE_BRIDGE_CWD=/mnt/user \
    VIBE_BRIDGE_USAGE_LOG=/root/.vibe/bridge-usage.jsonl \
    PIBOP_MCP_HTTP=1 \
    PIBOP_MCP_HOST=0.0.0.0 \
    PIBOP_MCP_PORT=8788 \
    PIBOP_MCP_PATH=/mcp \
    VIBE_MODEL_HOST=0.0.0.0 \
    VIBE_MODEL_PORT=8787

EXPOSE 8787 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "Promise.all([fetch('http://127.0.0.1:' + (process.env.PIBOP_MCP_PORT || 8788) + '/health'), fetch('http://127.0.0.1:' + (process.env.VIBE_MODEL_PORT || 8787) + '/health')]).then((rs) => process.exit(rs.every((r) => r.ok) ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/pibop-all.mjs"]
