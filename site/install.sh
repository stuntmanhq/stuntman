#!/bin/sh
# Stuntman installer for macOS and Linux.
#
#   curl -fsSL https://stuntmanhq.xyz/install.sh | sh
#
# What it does, and nothing else:
#   1. Uses your Node.js if it is version 20 or newer. Otherwise downloads
#      Node.js 22 from nodejs.org into ~/.stuntman/node, checks its SHA-256
#      against nodejs.org's list, and uses that copy. No sudo, nothing system-wide.
#   2. Installs the stuntman package from npm into ~/.stuntman/lib.
#   3. Writes a small `stuntman` launcher to ~/.stuntman/bin and adds that
#      folder to your PATH in your shell's startup file.
#   4. Sets up a practice account (`stuntman init --new`) if you have none yet.
#
# Remove it all with: rm -rf ~/.stuntman/node ~/.stuntman/lib ~/.stuntman/bin
# (your practice account and takes in ~/.stuntman stay until you delete them).

set -eu

ROOT="${STUNTMAN_INSTALL_DIR:-$HOME/.stuntman}"
MIRROR="${STUNTMAN_NODE_MIRROR:-https://nodejs.org/dist}"
NODE_LINE="latest-v22.x"

say() { printf '%s\n' "$*"; }
fail() { printf 'stuntman install: %s\n' "$*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || fail "this needs '$1'. Install it and run the line again."; }
need curl
need tar
need uname

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else fail "this needs sha256sum or shasum to check the Node.js download."
  fi
}

node_ok() {
  # True when $1 is a node binary of version 20 or newer.
  v=$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  [ "$v" -ge 20 ] 2>/dev/null
}

say ""
say "Stuntman: practice mode for AI agents"
say ""

mkdir -p "$ROOT"

# 1. Node.js
NODE=""
NPM=""
if command -v node >/dev/null 2>&1 && node_ok "$(command -v node)" && command -v npm >/dev/null 2>&1; then
  NODE="$(command -v node)"
  NPM="npm"
  say "Using your Node.js $("$NODE" -v)"
elif [ -x "$ROOT/node/bin/node" ] && node_ok "$ROOT/node/bin/node"; then
  NODE="$ROOT/node/bin/node"
  NPM="$ROOT/node/bin/npm"
  say "Using Stuntman's Node.js $("$NODE" -v)"
else
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "unsupported system $(uname -s). On Windows, use the PowerShell line instead." ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) fail "unsupported processor $(uname -m)." ;;
  esac
  say "Downloading Node.js 22 for $os-$arch (kept inside $ROOT/node)..."
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "$MIRROR/$NODE_LINE/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || fail "could not reach $MIRROR."
  file=$(grep -o "node-v[0-9.]*-$os-$arch\.tar\.gz" "$tmp/SHASUMS256.txt" | head -n 1)
  [ -n "$file" ] || fail "no Node.js 22 download found for $os-$arch."
  want=$(grep " $file\$" "$tmp/SHASUMS256.txt" | cut -d' ' -f1)
  curl -fsSL "$MIRROR/$NODE_LINE/$file" -o "$tmp/$file" || fail "the Node.js download failed."
  got=$(sha256 "$tmp/$file")
  [ "$got" = "$want" ] || fail "the Node.js download did not match its checksum, so it was not used."
  rm -rf "$ROOT/node"
  mkdir -p "$ROOT/node"
  tar -xzf "$tmp/$file" -C "$ROOT/node" --strip-components=1
  NODE="$ROOT/node/bin/node"
  NPM="$ROOT/node/bin/npm"
  node_ok "$NODE" || fail "the downloaded Node.js does not run on this machine."
  say "Node.js $("$NODE" -v) ready."
fi

# 2. The stuntman package, kept in its own folder.
say "Installing stuntman from npm..."
mkdir -p "$ROOT/lib"
PATH="$(dirname "$NODE"):$PATH" "$NPM" install --prefix "$ROOT/lib" --no-fund --no-audit --no-update-notifier --loglevel=error stuntman@latest >/dev/null \
  || fail "npm could not install stuntman."
CLI="$ROOT/lib/node_modules/stuntman/dist/cli.js"
[ -f "$CLI" ] || fail "stuntman was not installed where expected ($CLI)."

# 3. The launcher.
mkdir -p "$ROOT/bin"
cat > "$ROOT/bin/stuntman" <<LAUNCHER
#!/bin/sh
# Written by the Stuntman installer.
export STUNTMAN_NODE="$NODE"
export STUNTMAN_CLI="$CLI"
exec "$NODE" "$CLI" "\$@"
LAUNCHER
chmod 755 "$ROOT/bin/stuntman"

line="export PATH=\"$ROOT/bin:\$PATH\""
case "${SHELL:-}" in
  */zsh) rc="$HOME/.zshrc" ;;
  */bash) if [ "$(uname -s)" = Darwin ]; then rc="$HOME/.bash_profile"; else rc="$HOME/.bashrc"; fi ;;
  */fish) rc="" ;;
  *) rc="$HOME/.profile" ;;
esac
if [ -n "$rc" ]; then
  if ! grep -Fq "$ROOT/bin" "$rc" 2>/dev/null; then
    printf '\n# Stuntman\n%s\n' "$line" >> "$rc"
    say "Added $ROOT/bin to your PATH in $rc"
  fi
else
  say "Fish shell: run  fish_add_path $ROOT/bin  once to put stuntman on your PATH."
fi

VERSION=$("$ROOT/bin/stuntman" --version)
say "stuntman $VERSION installed."

# 4. A practice account, if there is none yet.
if [ ! -f "${STUNTMAN_HOME:-$HOME/.stuntman}/config.json" ] && [ "${STUNTMAN_SKIP_INIT:-}" != 1 ]; then
  say ""
  "$ROOT/bin/stuntman" init --new --eth 1 || say "Setup did not finish. Run  stuntman init --new  when you are online."
fi

say ""
say "Connect your agent:"
say "  Claude Code   claude mcp add stuntman -- \"$NODE\" \"$CLI\" mcp"
say "  Any MCP app   {\"mcpServers\":{\"stuntman\":{\"command\":\"$NODE\",\"args\":[\"$CLI\",\"mcp\"]}}}"
say "  Own RPC       stuntman rpc   (then use http://127.0.0.1:8545)"
say ""
say "Open a new terminal, then run  stuntman  to see where you are."
say "Docs: https://stuntmanhq.xyz/docs"
