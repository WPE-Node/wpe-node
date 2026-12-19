#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Publishes what a build made that no cache has yet: every store path in the build closure of the given installables
# (their dependencies and the tools that built them) that exists here, is not a fixed-output download, and is on
# neither cache.nixos.org nor the release cache TAG. Used for cross builds, whose whole dependency tree is missing
# from public caches. NIX_CACHE_ALSO names other release caches (tags, separated by spaces) whose paths are not
# published again, so a cache split over several releases holds each path once. Paths left half-built by a failed or stopped build are simply not there yet, so this publishes
# whatever finished and the next build picks up from it.
#
#   scripts/publish_new_paths.sh TAG INSTALLABLE...
#
# Needs NIX_CACHE_KEY_FILE (see publish_nix_cache.sh).
set -euo pipefail

if ! command -v jq >/dev/null; then
    exec nix shell nixpkgs#jq --command "$0" "$@"
fi

tag=${1:?usage: publish_new_paths.sh TAG INSTALLABLE...}
shift
repository=${GH_REPO:-WPE-Node/wpe-node}
release_url="https://github.com/$repository/releases/download/$tag"

derivations=$(nix path-info --derivation "$@")
# The outputs of every derivation in the closure that this store has; .drv files themselves are not published.
mapfile -t present < <(nix-store --query --requisites --include-outputs $derivations | grep -v '\.drv$' \
    | while read -r path; do [ -e "$path" ] && echo "$path"; done)
[ ${#present[@]} -gt 0 ] || { echo "nothing built"; exit 0; }

# Fixed-output paths (sources, npm tarballs) can always be downloaded again, so they are left out.
mapfile -t built < <(nix path-info --json --json-format 1 "${present[@]}" | jq -r 'to_entries[] | select(.value.ca == null) | .key')

missing() {
    local hash
    hash=$(basename "$1" | cut -d- -f1)
    curl -sfI "https://cache.nixos.org/$hash.narinfo" >/dev/null && return
    for tag_url in "$release_url" $also_urls; do
        curl -sfIL "$tag_url/$hash.narinfo" >/dev/null && return
    done
    echo "$1"
}
export -f missing
also_urls=""
for other in ${NIX_CACHE_ALSO:-}; do also_urls+=" https://github.com/$repository/releases/download/$other"; done
export release_url also_urls
mapfile -t new < <(printf '%s\n' "${built[@]}" | xargs -P 16 -I{} bash -c 'missing {}')

echo "${#present[@]} paths in the build closure here, ${#new[@]} in no cache yet"
[ ${#new[@]} -gt 0 ] || exit 0
exec "$(dirname "$0")/publish_nix_cache.sh" "$tag" "${new[@]}"
