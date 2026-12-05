#!/usr/bin/env bash
# Publishes built Nix store paths as a binary cache on a GitHub Release, for what no public cache builds (WPE WebKit).
#
#   scripts/publish_nix_cache.sh TAG STORE_PATH...
#
# Each path (not its dependencies, which come from cache.nixos.org) is signed with the key in $NIX_CACHE_KEY_FILE and
# uploaded to the release TAG as <hash>.nar.zst and <hash>.narinfo, with one nix-cache-info. The release's download URL,
# https://github.com/<repo>/releases/download/<TAG>, is then a substituter. Release assets cannot sit in folders, so
# each narinfo names its archive without the usual nar/ prefix; the URL is not part of what the signature covers.
set -euo pipefail

tag=${1:?usage: publish_nix_cache.sh TAG STORE_PATH...}
shift
[ $# -gt 0 ] || { echo "no store paths given" >&2; exit 2; }
key_file=${NIX_CACHE_KEY_FILE:?set NIX_CACHE_KEY_FILE to the secret signing key}
repository=${GH_REPO:-WPE-Node/wpe-node}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/cache" "$work/flat"

paths=()
for given in "$@"; do paths+=("$(readlink -f -- "$given")"); done

# Nix writes and signs the narinfo files itself; --no-recursive leaves the dependencies to cache.nixos.org.
nix copy --no-recursive --to "file://$work/cache?compression=zstd&secret-key=$key_file" "${paths[@]}"

for path in "${paths[@]}"; do
    hash=$(basename "$path" | cut -d- -f1)
    narinfo="$work/cache/$hash.narinfo"
    grep -q '^Sig: ' "$narinfo" || { echo "$path was not signed" >&2; exit 1; }
    archive=$(sed -n 's/^URL: nar\///p' "$narinfo")
    cp "$work/cache/nar/$archive" "$work/flat/$archive"
    sed 's/^URL: nar\//URL: /' "$narinfo" > "$work/flat/$hash.narinfo"
    echo "$path -> $archive ($(du -h "$work/flat/$archive" | cut -f1))"
done
cp "$work/cache/nix-cache-info" "$work/flat/nix-cache-info"

if ! gh release view "$tag" --repo "$repository" >/dev/null 2>&1; then
    gh release create "$tag" --repo "$repository" --latest=false --title "Nix binary cache: $tag" \
        --notes "Signed Nix substitutes for packages no public cache builds. Use https://github.com/$repository/releases/download/$tag as a substituter, with the public key in the flake's nixConfig."
fi
gh release upload "$tag" --repo "$repository" --clobber "$work"/flat/*
echo "published to https://github.com/$repository/releases/download/$tag"
