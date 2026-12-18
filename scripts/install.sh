#!/bin/sh
# Agetor CLI installer.  Usage:
#   curl -fsSL https://github.com/alamops/agetor/releases/latest/download/install.sh | sh
set -eu

REPO="alamops/agetor"
BASE="https://github.com/${REPO}/releases/latest/download"

red() { printf '\033[31m%s\033[0m\n' "$1"; }
grn() { printf '\033[32m%s\033[0m\n' "$1"; }
dim() { printf '\033[2m%s\033[0m\n' "$1"; }

# ── platform gate ──────────────────────────────────────────────────────────
OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS/$ARCH" in
  Darwin/arm64) ASSET="agetor-arm64" ;;
  Linux/x86_64 | Linux/amd64) ASSET="agetor-linux-x64" ;;
  Linux/aarch64 | Linux/arm64) ASSET="agetor-linux-arm64" ;;
  *)
    red "Agetor's CLI ships for arm64 macOS and x64/arm64 Linux (this is $OS $ARCH)."
    echo "  Use the desktop app, or build from source: https://github.com/${REPO}"
    exit 1
    ;;
esac

command -v curl >/dev/null 2>&1 || { red "missing required tool: curl"; exit 1; }
# macOS ships shasum; most Linux systems ship sha256sum (coreutils) instead.
if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  red "missing required tool: sha256sum or shasum"
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

dim "downloading ${ASSET}…"
curl -fL --proto '=https' --tlsv1.2 "${BASE}/${ASSET}" -o "$TMP/agetor"

# ── checksum (required — a missing one signals a tampered/partial release) ──
if ! curl -fsL "${BASE}/${ASSET}.sha256" -o "$TMP/agetor.sha256"; then
  red "could not fetch ${ASSET}.sha256 — refusing to install unverified"
  exit 1
fi
expected="$(awk '{print $1}' "$TMP/agetor.sha256")"
actual="$(sha256 "$TMP/agetor")"
if [ "$expected" != "$actual" ]; then
  red "checksum mismatch — refusing to install"
  echo "  expected $expected"
  echo "  actual   $actual"
  exit 1
fi
dim "checksum ok"

# The CLI's SQLite worker is a separate file (`new Worker` needs a real path).
# It must sit next to the binary, so verify and install it too.
dim "downloading core-worker.js…"
if ! curl -fsL "${BASE}/core-worker.js.sha256" -o "$TMP/core-worker.js.sha256"; then
  red "could not fetch core-worker.js.sha256 — refusing to install unverified"
  exit 1
fi
curl -fL --proto '=https' --tlsv1.2 "${BASE}/core-worker.js" -o "$TMP/core-worker.js"
worker_expected="$(awk '{print $1}' "$TMP/core-worker.js.sha256")"
worker_actual="$(sha256 "$TMP/core-worker.js")"
if [ "$worker_expected" != "$worker_actual" ]; then
  red "core-worker.js checksum mismatch — refusing to install"
  exit 1
fi

chmod +x "$TMP/agetor"
# curl usually doesn't set the quarantine xattr, but strip it defensively so a
# browser-downloaded copy never trips Gatekeeper.
xattr -d com.apple.quarantine "$TMP/agetor" 2>/dev/null || true

# ── choose an install dir ──────────────────────────────────────────────────
DEST_DIR="/usr/local/bin"
if [ -w "$DEST_DIR" ] || { [ ! -e "$DEST_DIR" ] && [ -w "$(dirname "$DEST_DIR")" ]; }; then
  mkdir -p "$DEST_DIR"
  mv "$TMP/agetor" "$DEST_DIR/agetor"
  mv "$TMP/core-worker.js" "$DEST_DIR/agetor-core-worker.js"
elif command -v sudo >/dev/null 2>&1 && [ -t 0 ]; then
  dim "installing to $DEST_DIR (needs sudo)…"
  sudo mkdir -p "$DEST_DIR"
  sudo mv "$TMP/agetor" "$DEST_DIR/agetor"
  sudo mv "$TMP/core-worker.js" "$DEST_DIR/agetor-core-worker.js"
else
  DEST_DIR="$HOME/.local/bin"
  mkdir -p "$DEST_DIR"
  mv "$TMP/agetor" "$DEST_DIR/agetor"
  mv "$TMP/core-worker.js" "$DEST_DIR/agetor-core-worker.js"
fi
DEST="$DEST_DIR/agetor"
grn "installed → $DEST"

# ── verify ─────────────────────────────────────────────────────────────────
if "$DEST" --version >/dev/null 2>&1; then
  dim "version $("$DEST" --version)"
else
  red "installed, but '$DEST --version' failed to run"
fi

# ── PATH + shadow hints ────────────────────────────────────────────────────
case ":$PATH:" in
  *":$DEST_DIR:"*) : ;;
  *)
    echo
    echo "Add $DEST_DIR to your PATH (then restart your shell):"
    echo "  export PATH=\"$DEST_DIR:\$PATH\""
    ;;
esac

existing="$(command -v agetor 2>/dev/null || true)"
if [ -n "$existing" ] && [ "$existing" != "$DEST" ]; then
  echo
  dim "note: another 'agetor' on PATH at $existing may shadow $DEST"
fi

echo
grn "done — run 'agetor' for the dashboard, or 'agetor add' to create a task."
