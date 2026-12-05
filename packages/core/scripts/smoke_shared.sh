#!/usr/bin/env bash
# Runs two apps in one real window host on a private Xvfb display and D-Bus, and prints whether they stayed apart.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
display=":$(( 100 + RANDOM % 800 ))"
scratch=$(mktemp -d)

Xvfb "$display" -screen 0 1280x800x24 -nolisten tcp &
xvfb_pid=$!
trap 'kill $xvfb_pid 2>/dev/null || true; rm -rf "$scratch"' EXIT
sleep 1

DISPLAY="$display" GDK_BACKEND=x11 WAYLAND_DISPLAY="" XDG_DATA_HOME="$scratch/data" XDG_CACHE_HOME="$scratch/cache" \
    "$root/scripts/with_host.sh" dbus-run-session -- timeout 60 node "$root/tests/fixtures/shared_check.mjs"
