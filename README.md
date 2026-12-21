<p align="center">
  <img src="assets/pibop-logo.png" alt="PiBop — featuring Mayu" width="760" />
</p>

<h1 align="center">PiBop</h1>

<p align="center">
  <strong>Cowboy Bebop-style bridge between the <a href="https://github.com/earendil-works/pi">pi</a> coding agent and Mistral Vibe.</strong><br/>
  <em>See you, space piboy.</em>
</p>


---

PiBop connects **pi** and **Mistral Vibe (ACP)** with zero external npm dependencies (Node.js 18+ built-ins only):

1. **MCP → ACP bridge** (`src/pibop-mcp-bridge.mjs`) — exposes Mistral Vibe as native `pibop_*` MCP tools (`pibop_new`, `pibop_prompt`, `pibop_list`, `pibop_load`, `pibop_fork`, `pibop_close`, `pibop_usage`).
2. **OpenAI-compatible model endpoint** (`src/pibop-openai-bridge.mjs`) — exposes Vibe models (`vibe/*`) as a standard `openai-completions` provider on `http://127.0.0.1:8787/v1`, streaming SSE deltas and forwarding Vibe tool calls back to `pi`.
3. **Sticky model extension** (`src/remember-model.ts`) — remembers the last model selected in `pi` as the default for your next session.

---

## Quick Install

Requires **Node.js 18+** and **Mistral Vibe** (`vibe-acp` on `PATH`, or pass `--vibe-acp <path>`).

### Linux & macOS

```bash
curl -fsSL https://raw.githubusercontent.com/danalec/pibop/main/install.sh | bash
```

Or from a local clone:

```bash
./install.sh
```

### Windows

**One-liner (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/danalec/pibop/main/install.ps1 | iex
```

**Local / Double-click installer:**

- Double-click **`install.cmd`** in Explorer, or run `.\install.ps1` in PowerShell.

### Via Node / npm (any OS)

```bash
node bin/pibop.mjs install
# or install globally:
npm install -g .
pibop install
```

### What the installer does

- Safely backs up and merges `~/.pi/agent/mcp.json`, `~/.pi/agent/models.json`, and `~/.pi/agent/settings.json` (preserving all existing servers, providers, and models).
- Registers login autostart (`systemd --user` on Linux, `launchd` on macOS, hidden Startup launcher on Windows; pass `--no-service` to skip).
- Starts the local model bridge and verifies `http://127.0.0.1:8787/health`.
- Pass `--default` to make `vibe/mistral-large-4` your default `pi` model immediately.

To remove everything cleanly later:

```bash
pibop uninstall
```

---

## Usage

### Use Vibe directly as a `pi` model

```bash
pi --model vibe/mistral-large-4
pi --model vibe/deepseek-v4.1-flash --thinking low
pi --list-models vibe
```

Included models: `mistral-large-4`, `deepseek-v4.1-flash`, `mistral-medium-3.5`, `zai-glm-5-3`, `zai-glm-5-3-flash`.

### Delegate tasks to Vibe via MCP

Ask `pi` to delegate work with `pibop_new` → `pibop_prompt` → `pibop_fork` → `pibop_close` (or check plan balance with `pibop_usage`).

### CLI commands

```bash
pibop install [--default] [--port 8787] [--vibe-acp /path/to/vibe-acp] [--no-service]
pibop uninstall
pibop start | stop | restart | status
pibop doctor
pibop serve   # run HTTP model bridge in foreground
pibop mcp     # run MCP stdio bridge directly
pibop mcp --http --host 0.0.0.0 --port 8788   # streamable HTTP MCP for the LAN
```

### MCP over streamable HTTP / Docker

The MCP bridge also serves the same `pibop_*` tools over MCP **streamable HTTP**
(stateless: JSON responses, no `Mcp-Session-Id`, `GET` returns 405), so a single
instance can serve every harness on the network:

```bash
pibop mcp --http --host 0.0.0.0 --port 8788
# or: PIBOP_MCP_HTTP=1 node src/pibop-mcp-bridge.mjs
```

Clients register it as:

```json
{
  "mcpServers": {
    "pibop": {
      "type": "http",
      "url": "http://<host>:8788/mcp",
      "timeout": 600
    }
  }
}
```

`GET /health` reports status. Set `PIBOP_MCP_TOKEN` to require
`Authorization: Bearer <token>` (in pi: `"headers": { "Authorization": "Bearer <token>" }`).

For Docker / Unraid, see `Dockerfile`, `docker-compose.yml` and
`docker/pibop-unraid.xml`:

```bash
MISTRAL_API_KEY=... docker compose up -d --build
```

The container mounts `/mnt/user:/mnt/user` (same path inside and outside), so
session `cwd` values passed to `pibop_new`/`pibop_prompt` must be container paths
(e.g. `/mnt/user/appdata/...`), not Windows paths.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `VIBE_ACP_EXE` | auto-detected on `PATH` / OS defaults | Path to `vibe-acp` / `vibe-acp.exe` |
| `VIBE_MODEL_HOST` | `127.0.0.1` | Bind address for the OpenAI-compatible HTTP bridge |
| `VIBE_MODEL_PORT` | `8787` | Port for the HTTP bridge |
| `VIBE_BRIDGE_CWD` | current working directory | Default workspace directory for new ACP sessions |
| `VIBE_BRIDGE_USAGE_LOG` | `~/.vibe/bridge-usage.jsonl` | JSONL file for per-turn token accounting |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Override `pi` config directory |
| `PIBOP_MCP_HTTP` | unset | `1` serves the MCP bridge over streamable HTTP instead of stdio |
| `PIBOP_MCP_HOST` | `127.0.0.1` | Bind address for the MCP HTTP server |
| `PIBOP_MCP_PORT` | `8788` | Port for the MCP HTTP server |
| `PIBOP_MCP_PATH` | `/mcp` | Endpoint path for the MCP HTTP server |
| `PIBOP_MCP_TOKEN` | unset | Optional bearer token required on the MCP HTTP endpoint |

---

## Project Layout

```text
pibop/
├── assets/
│   ├── LICENSE                 # Proprietary All Rights Reserved (Mayu & logos)
│   ├── pibop-icon.png          # Mayu app icon (512×512 RGBA)
│   ├── pibop-icon.ico          # Multi-size Windows icon
│   └── pibop-logo.png          # Hero logo banner
├── bin/
│   ├── pibop.mjs               # Cross-platform CLI & installer entrypoint
│   ├── pibop-model-server.cmd  # Windows foreground launcher
│   └── pibop-model-server.sh   # Linux/macOS foreground launcher
├── src/
│   ├── pibop-shared.mjs        # Shared config, vibe-acp discovery, usage logging
│   ├── pibop-mcp-bridge.mjs    # MCP stdio server → ACP client
│   ├── pibop-openai-bridge.mjs # OpenAI-compatible HTTP server → ACP client
│   ├── pibop-installer.mjs     # Cross-platform pi config & service installer
│   └── remember-model.ts       # pi extension: sticky last-used model
├── install.sh                  # Linux & macOS one-line / local installer
├── install.ps1                 # Windows PowerShell one-line / local installer
├── install.cmd                 # Windows double-click installer
├── LICENSE-MIT                 # MIT license (code & docs)
├── LICENSE-APACHE              # Apache-2.0 license (code & docs)
└── package.json
```

---

## License

- **Code, scripts, installers, tests, and documentation:** dual-licensed under **[MIT](LICENSE-MIT) OR [Apache-2.0](LICENSE-APACHE)** (`MIT OR Apache-2.0`), at your option.
- **Mascot (Mayu the Shiba Inu), logos, and icons (`assets/`):** **All Rights Reserved — Proprietary / No Sharing or Redistribution** (see [assets/LICENSE](assets/LICENSE)). These visual assets are explicitly excluded from the MIT and Apache-2.0 licenses and may not be shared, copied, redistributed, modified, or reused without prior written permission. Forks or redistributions of the PiBop code must remove the `assets/` directory.
