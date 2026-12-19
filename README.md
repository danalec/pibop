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
- Discovers all models advertised by Vibe over ACP and writes the same catalog to `~/.pi/agent/models.json` and `settings.json` (with the built-in list as an offline fallback).
- Registers login autostart (`systemd --user` on Linux, `launchd` on macOS, hidden Startup launcher on Windows; pass `--no-service` to skip).
- Starts the local model bridge and verifies `http://127.0.0.1:8787/health`.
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
```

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
