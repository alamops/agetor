#!/usr/bin/env bash
# Pairs a pretend phone with the real Linux key helper on a screen nobody sees: a throwaway HOME, session bus, GNOME Keyring and X server, with
# xdotool as the owner (scripts/qa/companion-pairing.ts). It needs xvfb, xdotool, gnome-keyring, dbus and GTK 3, and vendor/keyhelper built.
# The second phone checks the way with a password that exists already.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ "${1:-}" != "--inside" ]]; then
  HOME_DIR="$(mktemp -d)"
  trap 'rm -rf "$HOME_DIR"' EXIT
  mkdir -m 700 "$HOME_DIR/run"
  export HOME="$HOME_DIR" XDG_DATA_HOME="$HOME_DIR/data" XDG_CONFIG_HOME="$HOME_DIR/config" XDG_CACHE_HOME="$HOME_DIR/cache" XDG_RUNTIME_DIR="$HOME_DIR/run"
  export GDK_BACKEND=x11 NO_AT_BRIDGE=1
  timeout 90 dbus-run-session -- xvfb-run -a -s "-screen 0 900x900x24" "$0" --inside
  exit
fi
printf 'login' | gnome-keyring-daemon --unlock --components=secrets > /dev/null
vendor/keyhelper/agetor-keyhelper selftest
for phone in first second; do
  echo "== the $phone phone"
  bun scripts/qa/companion-pairing.ts --xdotool
done
