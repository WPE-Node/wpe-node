#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Starts the WPE host daemon on WPE's headless display, then runs the sample app on its own: it must join the daemon on
# its socket, since the host it would otherwise start is `false`. Prints the app's report.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
mkdir -m 0700 "$scratch/runtime"
export WPE_DISPLAY=wpe-display-headless XDG_RUNTIME_DIR="$scratch/runtime" XDG_DATA_HOME="$scratch/data" XDG_CACHE_HOME="$scratch/cache" GIO_USE_VFS=local

run() {
    "$WPE_NODE_HOST" > "$scratch/daemon.log" &
    daemon=$!
    trap 'kill $daemon 2>/dev/null || true; rm -rf "$scratch"' EXIT
    for _ in $(seq 50); do grep -q '^listening ' "$scratch/daemon.log" 2>/dev/null && break; sleep 0.1; done
    WPE_NODE_HOST=false timeout 60 node "$root/dist/node/cli.js" "${1:-$root/tests/fixtures/sample_app}"
}
export -f run
export root scratch

"$root/scripts/with_host.sh" dbus-run-session -- bash -c 'run "$@"' run "$@"
