#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Publishes built Nix store paths as a binary cache on a GitHub Release, for what no public cache builds (WPE WebKit).
#
#   scripts/publish_nix_cache.sh TAG STORE_PATH...
#
# Each path (not its dependencies, which come from cache.nixos.org) is signed with the key in $NIX_CACHE_KEY_FILE and
# uploaded to the release TAG as <file hash>.nar.zst and <hash>.narinfo, with one nix-cache-info. Archives are named by
# their own hash, as cache.nixos.org's are, so two jobs publishing the same path at once can never leave a narinfo
# naming the other job's archive. The release's download URL,
# https://github.com/<repo>/releases/download/<TAG>, is then a substituter. Nix's own file:// cache cannot take a path
# without its dependencies, so the archive and narinfo are written here from what `nix path-info` reports, and the
# signature is Nix's own (`nix store sign`, which needs this user to be a trusted Nix user). Release assets cannot sit
# in folders, so each narinfo names its archive with no nar/ prefix; the URL is not part of what the signature covers.
# A RUN_DRY=1 run writes the files to $RUN_DRY_DIR (default ./nix-cache) and uploads nothing.
set -euo pipefail

# jq and zstd come from nixpkgs when the system lacks them.
if ! command -v jq >/dev/null || ! command -v zstd >/dev/null; then
    exec nix shell nixpkgs#jq nixpkgs#zstd --command "$0" "$@"
fi

tag=${1:?usage: publish_nix_cache.sh TAG STORE_PATH...}
shift
[ $# -gt 0 ] || { echo "no store paths given" >&2; exit 2; }
key_file=${NIX_CACHE_KEY_FILE:?set NIX_CACHE_KEY_FILE to the secret signing key}
repository=${GH_REPO:-WPE-Node/wpe-node}
key_name=$(cut -d: -f1 "$key_file")

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for given in "$@"; do
    path=$(readlink -f -- "$given")
    hash=$(basename "$path" | cut -d- -f1)

    nix store sign --key-file "$key_file" "$path"
    nix store dump-path "$path" | zstd -T0 -q -"${NIX_CACHE_ZSTD_LEVEL:-19}" > "$work/archive.nar.zst"

    info=$(nix path-info --json --json-format 1 --sigs "$path")
    nar_hash=$(nix hash convert --to nix32 "$(jq -r '.[].narHash' <<< "$info")")
    file_hash=$(nix hash file --type sha256 --base32 "$work/archive.nar.zst")
    mv "$work/archive.nar.zst" "$work/$file_hash.nar.zst"
    {
        echo "StorePath: $path"
        echo "URL: $file_hash.nar.zst"
        echo "Compression: zstd"
        echo "FileHash: sha256:$file_hash"
        echo "FileSize: $(stat -c %s "$work/$file_hash.nar.zst")"
        echo "NarHash: sha256:$nar_hash"
        jq -r '.[] | "NarSize: \(.narSize)",
                     "References: \(.references | map(split("/")[-1]) | sort | join(" "))",
                     (if .deriver then "Deriver: \(.deriver | split("/")[-1])" else empty end)' <<< "$info"
        jq -r --arg key "$key_name:" '.[].signatures[] | select(startswith($key)) | "Sig: \(.)"' <<< "$info"
    } > "$work/$hash.narinfo"
    grep -q "^Sig: $key_name:" "$work/$hash.narinfo" || { echo "$path was not signed with $key_name" >&2; exit 1; }
    echo "$path -> $file_hash.nar.zst ($(du -h --apparent-size "$work/$file_hash.nar.zst" | cut -f1))"
done
printf 'StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 50\n' > "$work/nix-cache-info"

if [ -n "${RUN_DRY:-}" ]; then
    mkdir -p "${RUN_DRY_DIR:-nix-cache}"
    cp "$work"/* "${RUN_DRY_DIR:-nix-cache}/"
    echo "dry run: files in ${RUN_DRY_DIR:-nix-cache}, nothing uploaded"
    exit 0
fi

if ! gh release view "$tag" --repo "$repository" >/dev/null 2>&1; then
    gh release create "$tag" --repo "$repository" --latest=false --title "Nix binary cache: $tag" \
        --notes "Signed Nix substitutes for packages no public cache builds. Use https://github.com/$repository/releases/download/$tag as a substituter, with the public key in the flake's nixConfig."
fi
# Archives go up before the narinfos that name them, so a reader never finds a narinfo whose archive is missing. GitHub
# limits how fast content is created, so files go up in small groups, and a refused group is retried after a wait.
upload() {
    local attempt
    for attempt in 1 2 3 4 5 6 7 8; do
        gh release upload "$tag" --repo "$repository" --clobber "$@" && return 0
        echo "upload refused (attempt $attempt), waiting" >&2
        sleep $((attempt * 60))
    done
    return 1
}
in_groups() {
    local group=()
    for file in "$@"; do
        group+=("$file")
        if [ ${#group[@]} -ge 20 ]; then upload "${group[@]}"; group=(); sleep 15; fi
    done
    [ ${#group[@]} -eq 0 ] || upload "${group[@]}"
}
in_groups "$work"/*.nar.zst
in_groups "$work"/*.narinfo "$work/nix-cache-info"
echo "published to https://github.com/$repository/releases/download/$tag"
