#!/usr/bin/env bash
# Runs two apps in one real WPE host on WPE's headless display and a private D-Bus, and prints whether they stayed
# apart.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

WPE_DISPLAY=wpe-display-headless XDG_DATA_HOME="$scratch/data" XDG_CACHE_HOME="$scratch/cache" GIO_USE_VFS=local \
    "$root/scripts/with_host.sh" dbus-run-session -- timeout 60 node "$root/tests/fixtures/shared_check.mjs"
