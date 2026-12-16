#!/usr/bin/env bash
# PiBop multiplatform installer for Linux and macOS.
# Works both locally (`./install.sh`) and via one-liner:
#   curl -fsSL https://raw.githubusercontent.com/danalec/pibop/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/danalec/pibop/main/install.sh | bash -s -- --default

set -euo pipefail

REPO_URL="${PIBOP_REPO_URL:-https://github.com/danalec/pibop.git}"
REPO_ARCHIVE="${PIBOP_ARCHIVE_URL:-https://github.com/danalec/pibop/archive/refs/heads/main.tar.gz}"
DEFAULT_PREFIX="${PIBOP_HOME:-$HOME/.local/share/pibop}"
BIN_DIR="${PIBOP_BIN_DIR:-$HOME/.local/bin}"

UNINSTALL=0
CUSTOM_PREFIX=""
PASS_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --prefix)
      CUSTOM_PREFIX="${2:-}"
      shift 2
      ;;
    --prefix=*)
      CUSTOM_PREFIX="${1#*=}"
      shift
      ;;
    *)
      PASS_ARGS+=("$1")
      shift
      ;;
  esac
done

say() { printf '[pibop] %s\n' "$*"; }
die() { printf '[pibop] Error: %s\n' "$*" >&2; exit 1; }

# 1. Verify Node.js >= 18
if ! command -v node >/dev/null 2>&1; then
  die "Node.js 18+ is required. Install it via your package manager (brew install node / apt install nodejs / nvm) and re-run."
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 18 ]]; then
  die "Node.js 18+ is required (found v$(node -v))."
fi

# 2. Detect whether we are running from a local checkout or via curl pipe
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

if [[ -n "$CUSTOM_PREFIX" ]]; then
  INSTALL_DIR="$CUSTOM_PREFIX"
elif [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/bin/pibop.mjs" && -f "$SCRIPT_DIR/src/pibop-installer.mjs" ]]; then
  INSTALL_DIR="$SCRIPT_DIR"
else
  INSTALL_DIR="$DEFAULT_PREFIX"
fi

# 3. Handle uninstall
if [[ "$UNINSTALL" -eq 1 ]]; then
  if [[ -f "$INSTALL_DIR/bin/pibop.mjs" ]]; then
    node "$INSTALL_DIR/bin/pibop.mjs" uninstall ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}
  fi
  if [[ -L "$BIN_DIR/pibop" || -f "$BIN_DIR/pibop" ]]; then
    rm -f "$BIN_DIR/pibop"
    say "Removed $BIN_DIR/pibop"
  fi
  if [[ "$INSTALL_DIR" == "$DEFAULT_PREFIX" && -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    say "Removed $INSTALL_DIR"
  fi
  say "PiBop uninstalled."
  exit 0
fi

# 4. If running remotely (or into a custom prefix), fetch/sync source into INSTALL_DIR
if [[ ! -f "$INSTALL_DIR/bin/pibop.mjs" ]]; then
  mkdir -p "$(dirname "$INSTALL_DIR")"
  if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/bin/pibop.mjs" ]]; then
    say "Copying PiBop into $INSTALL_DIR..."
    rm -rf "$INSTALL_DIR"
    mkdir -p "$INSTALL_DIR"
    cp -R "$SCRIPT_DIR/bin" "$SCRIPT_DIR/src" "$SCRIPT_DIR/package.json" "$INSTALL_DIR/"
  elif command -v git >/dev/null 2>&1; then
    say "Cloning PiBop into $INSTALL_DIR..."
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  elif command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
    say "Downloading PiBop archive into $INSTALL_DIR..."
    TMP_DIR="$(mktemp -d)"
    trap 'rm -rf "$TMP_DIR"' EXIT
    curl -fsSL "$REPO_ARCHIVE" | tar -xz -C "$TMP_DIR"
    EXTRACTED=""
    for d in "$TMP_DIR"/*; do
      if [[ -d "$d" ]]; then
        EXTRACTED="$d"
        break
      fi
    done
    [[ -n "$EXTRACTED" ]] || die "Failed to extract PiBop archive."
    rm -rf "$INSTALL_DIR"
    mv "$EXTRACTED" "$INSTALL_DIR"
  else
    die "Neither git nor curl+tar is available to download PiBop."
  fi
elif [[ -d "$INSTALL_DIR/.git" && -z "$SCRIPT_DIR" ]]; then
  say "Updating existing PiBop checkout in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only >/dev/null 2>&1 || true
fi

chmod +x "$INSTALL_DIR/bin/pibop.mjs" "$INSTALL_DIR/bin/pibop-model-server.sh" 2>/dev/null || true

# 5. Install `pibop` launcher into ~/.local/bin
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/pibop" <<EOF
#!/usr/bin/env bash
exec node "$INSTALL_DIR/bin/pibop.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/pibop"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    say "Note: add $BIN_DIR to your PATH to invoke \`pibop\` from any shell."
    ;;
esac

# 6. Configure pi and start the local bridge
node "$INSTALL_DIR/bin/pibop.mjs" install ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}
