#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Runs the sample app on WPE's headless display and a private D-Bus, so nothing reaches the desktop, and prints the
# app's report.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

WPE_DISPLAY=wpe-display-headless XDG_DATA_HOME="$scratch/data" XDG_CACHE_HOME="$scratch/cache" GIO_USE_VFS=local \
    "$root/scripts/with_host.sh" dbus-run-session -- timeout 60 node "$root/dist/node/cli.js" "${1:-$root/tests/fixtures/sample_app}"
