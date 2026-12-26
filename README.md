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

- Safely backs up and merges `~/.pi/agent/mcp.json`, `~/.pi/agent/models.json`, and `~/.pi/agent/settings.json` (preserving all existing servers, providers, and models). These files carry keys, so backups are written owner-only (`0600`).
- Discovers all models advertised by Vibe over ACP and writes the same catalog to `~/.pi/agent/models.json` and `settings.json` (with the built-in list as an offline fallback).
- Registers `providers.vibe` with the model bridge's client token; the bridge answers `401` to any other key. A default model known by an old name (`mistral-5`) follows it to its current id.
- Registers login autostart (`systemd --user` on Linux, `launchd` on macOS, hidden Startup launcher on Windows; pass `--no-service` to skip).
- Starts the local model bridge and verifies `http://127.0.0.1:8787/health`. The bridge records its pid file however it is started (login launcher, service manager, `pibop serve`), so `pibop stop` and `pibop status` work for all of them.
- Pass `--default` to make the current model from the discovered Vibe catalog your default `pi` model immediately.

To remove everything cleanly later:

```bash
pibop uninstall
```

---

## Usage

### Use Vibe directly as a `pi` model

```bash
pi --list-models vibe
pi --model vibe/<model-id>
pi --model vibe/<model-id> --thinking low
```

The model IDs come from Vibe's current ACP catalog. The same catalog is available at `GET http://127.0.0.1:8787/v1/models`; the bridge caches it for five minutes, refreshes it on demand after that, and updates it after new ACP sessions. Run `pibop install` again to refresh the static snapshot in Pi's `models.json` and `settings.json`. If ACP is unavailable, PiBop keeps its built-in fallback catalog.

The fallback catalog is `mistral-5-flash` (`mistral-5` for short), `mistral-large-4`, `deepseek-v4.1-flash`, `mistral-medium-3.5`, `zai-glm-5-3`, `zai-glm-5-3-flash`.

- Vibe's own ids and aliases are accepted wherever a model is named (`--model`, the `model` argument of `pibop_new` / `pibop_prompt`, the OpenAI `model` field). A `[[models]]` alias from `~/.vibe/config.toml` is preferred over the server id.
- A thinking level the model does not have becomes the nearest one it does (`medium` on Mistral 5 → `low`), so a turn is never rejected with a 400.
- Vibe only runs models listed in `allowed_models` of its `~/.vibe/config.toml`. One left out is reported as an error naming the models Vibe can select, never swapped silently for another. To use Mistral 5 with a personalised config, add it:

  ```toml
  allowed_models = ["mistral-large-4", "mistral-5-0-flash"]
  ```

- Vibe saves the last model and thinking level PiBop sets as the default for that Vibe home.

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

`pibop doctor` checks Node, `vibe-acp` and the three pi config files, then asks the bridge at
the address in `models.json` (the one `pi` uses) whether it is healthy and whether it accepts
the `apiKey` there. A stale or rotated client token is a `401` on every `vibe/*` turn, so
anything short of the bridge's confirmation is reported as a failure.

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
docker compose up -d --build
```

The container runs both services in one process (`src/pibop-all.mjs`): MCP on
`8788` and the OpenAI-compatible model endpoint on `8787` (published as `8789`
in the compose file, because `8787` is often already taken on Unraid).

The container mounts `/mnt/user:/mnt/user` (same path inside and outside), so
session `cwd` values passed to `pibop_new`/`pibop_prompt` must be container paths
(e.g. `/mnt/user/appdata/...`), not Windows paths.

### Credentials over HTTP (`/admin`)

No secret lives in `docker-compose.yml`, the Unraid template or the image. The
Mistral API key and the LAN bearer tokens are stored in
`~/.vibe/pibop/secrets.json` (mode `0600`), i.e. `/mnt/user/appdata/pibop/vibe/pibop/secrets.json`
on Unraid.

On first start PiBop generates an **admin token** and a **client token** in that
file. Read the admin token with:

```bash
docker exec pibop cat /root/.vibe/pibop/secrets.json
```

Then open `http://<host>:8789/admin`, paste the admin token and save the Mistral
API key. Saving a key restarts `vibe-acp` so the new key is used immediately.
The page also shows the client token to put in `models.json`. The same API
works over curl:

```bash
# status (masked key + client token)
curl -s -H "Authorization: Bearer $ADMIN" http://<host>:8789/admin/api/status
# add / replace the Mistral API key
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
     -d '{"api_key":"mstrl_..."}' http://<host>:8789/admin/api/key
# remove it
curl -s -X DELETE -H "Authorization: Bearer $ADMIN" http://<host>:8789/admin/api/key
# rotate the client token used by /v1/*
curl -s -X POST -H "Authorization: Bearer $ADMIN" http://<host>:8789/admin/api/client-token/rotate
```

`/v1/*` requires `Authorization: Bearer <clientToken>` by default
(`PIBOP_MODEL_AUTH=off` disables it). In `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "vibe": {
      "name": "Mistral Vibe (ACP)",
      "baseUrl": "http://<host>:8789/v1",
      "api": "openai-completions",
      "apiKey": "<clientToken>"
    }
  }
}
```

An admin token, client token or key supplied through the environment
(`PIBOP_ADMIN_TOKEN`, `PIBOP_MODEL_TOKEN`, `MISTRAL_API_KEY`) always overrides
the stored value.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `VIBE_ACP_EXE` | auto-detected on `PATH` / OS defaults | Path to `vibe-acp` / `vibe-acp.exe` |
| `VIBE_MODEL_HOST` | `127.0.0.1` | Bind address for the OpenAI-compatible HTTP bridge |
| `VIBE_MODEL_PORT` | `8787` | Port for the HTTP bridge |
| `VIBE_BRIDGE_CWD` | current working directory | Default workspace directory for new ACP sessions |
| `VIBE_BRIDGE_USAGE_LOG` | `~/.vibe/bridge-usage.jsonl` | JSONL file for per-turn token accounting |
| `PIBOP_PID_FILE` | unset | Set by `pibop start`, `pibop serve` and the launchers: the model bridge records its pid here for `pibop stop` / `status` |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Override `pi` config directory |
| `PIBOP_MCP_HTTP` | unset | `1` serves the MCP bridge over streamable HTTP instead of stdio |
| `PIBOP_MCP_HOST` | `127.0.0.1` | Bind address for the MCP HTTP server |
| `PIBOP_MCP_PORT` | `8788` | Port for the MCP HTTP server |
| `PIBOP_MCP_PATH` | `/mcp` | Endpoint path for the MCP HTTP server |
| `PIBOP_MCP_TOKEN` | unset | Optional bearer token required on the MCP HTTP endpoint |
| `PIBOP_ADMIN_TOKEN` | generated in `secrets.json` | Bearer token for `/admin/api/*` |
| `PIBOP_MODEL_TOKEN` | generated in `secrets.json` | Bearer token required on the model endpoint `/v1/*` |
| `PIBOP_MODEL_AUTH` | `on` | `off` disables the `/v1/*` bearer requirement |
| `PIBOP_SECRETS_FILE` | `~/.vibe/pibop/secrets.json` | Override the secrets file path |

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
│   ├── pibop-catalog.mjs       # Dynamic ACP model catalog + offline fallback
│   ├── pibop-secrets.mjs       # Secrets store (Mistral key + admin/client tokens)
│   ├── pibop-admin.mjs         # /admin HTTP credentials UI + API
│   ├── pibop-mcp-bridge.mjs    # MCP stdio/HTTP server → ACP client
│   ├── pibop-openai-bridge.mjs # OpenAI-compatible HTTP server → ACP client
│   ├── pibop-all.mjs           # Container entrypoint: MCP + model endpoint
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
