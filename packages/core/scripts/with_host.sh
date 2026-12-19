#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Runs a command with the WPE host daemon from this repository's flake, as the Nix package's wrapper does: WPE WebKit
# comes from the project's release cache, and the daemon is built from host/.
set -euo pipefail

repository=$(cd "$(dirname "$0")/../../.." && pwd)
host=$(nix build --no-link --print-out-paths --accept-flake-config "$repository#host")

WPE_NODE_HOST="$host/bin/wpe-node-host" "$@"
