#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Creates the signing key for WPE-Node's Nix binary cache, once. The secret key stays in a private file here and in the
# repository's NIX_CACHE_PRIVATE_KEY secret; the public key goes in the NIX_CACHE_PUBLIC_KEY variable and is printed, for
# the flake's nixConfig. Nothing secret is printed.
#
#   scripts/new_nix_cache_key.sh [KEY_FILE]   (default ~/.config/wpe-node/nix-cache-secret.key)
set -euo pipefail

key_file=${1:-$HOME/.config/wpe-node/nix-cache-secret.key}
repository=${GH_REPO:-WPE-Node/wpe-node}

if [ -e "$key_file" ]; then
    echo "$key_file already exists; not replacing it" >&2
    exit 1
fi
umask 077
mkdir -p "$(dirname "$key_file")"
nix key generate-secret --key-name wpe-node-1 > "$key_file"
public=$(nix key convert-secret-to-public < "$key_file")

gh secret set NIX_CACHE_PRIVATE_KEY --repo "$repository" < "$key_file"
gh variable set NIX_CACHE_PUBLIC_KEY --repo "$repository" --body "$public"
echo "secret key: $key_file (mode $(stat -c %a "$key_file")), and the NIX_CACHE_PRIVATE_KEY secret"
echo "public key: $public"
