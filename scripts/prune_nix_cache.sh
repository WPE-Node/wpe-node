#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Deletes what the release cache TAG holds for builds that are gone: every narinfo whose store path is no output of
# the build closure of the given installables, and every archive no remaining narinfo names. A GitHub release holds at
# most 1000 files and each cached path takes two, so without this a cache fills up after a few nixpkgs updates.
#
#   scripts/prune_nix_cache.sh TAG INSTALLABLE...
#
# The installables are what the cache is for, such as the flake's armv7l packages; everything their builds use is kept.
# An archive no narinfo names is only deleted once it is a day old, since a build elsewhere may have just uploaded it
# and not yet its narinfo. PRUNE_DRY=1 lists what would go and deletes nothing.
set -euo pipefail

if ! command -v jq >/dev/null; then
    exec nix shell nixpkgs#jq --command "$0" "$@"
fi

tag=${1:?usage: prune_nix_cache.sh TAG INSTALLABLE...}
shift
[ $# -gt 0 ] || { echo "no installables given" >&2; exit 2; }
repository=${GH_REPO:-WPE-Node/wpe-node}
release_url="https://github.com/$repository/releases/download/$tag"

# The hash part of every output path in the build closure. Nix's JSON differs between versions (full or base paths,
# under "derivations" or not), so only the base name of each path is read.
keep=$(nix derivation show --recursive "$@" \
    | jq -r '(.derivations // .) | .[] | .outputs[] | .path // empty' | xargs -n1 basename | cut -d- -f1 | sort -u)
[ "$(wc -l <<< "$keep")" -gt 10 ] || { echo "the build closure looks empty; not pruning" >&2; exit 1; }

release_id=$(gh api "repos/$repository/releases/tags/$tag" --jq .id)
assets=$(gh api --paginate "repos/$repository/releases/$release_id/assets?per_page=100" \
    --jq '.[] | "\(.id) \(.name) \(.created_at)"')
total=$(wc -l <<< "$assets")

stale=() kept_infos=()
while read -r id name _; do
    [[ $name == *.narinfo ]] || continue
    if grep -qx "${name%.narinfo}" <<< "$keep"; then kept_infos+=("$name"); else stale+=("$id $name"); fi
done <<< "$assets"

# The archives each side's narinfos name. An archive a stale narinfo names goes with it; one no narinfo names at all
# goes once it is a day old.
archives_of() { [ $# -eq 0 ] || printf '%s\n' "$@" | xargs -P 16 -I{} curl -sfL "$release_url/{}" | sed -n 's/^URL: //p' | sort -u; }
kept_archives=$(archives_of "${kept_infos[@]}")
stale_archives=$(archives_of $(printf '%s\n' "${stale[@]}" | cut -d' ' -f2))
day_ago=$(date -u -d '1 day ago' +%Y-%m-%dT%H:%M:%SZ)
while read -r id name created; do
    [[ $name == *.nar.zst ]] || continue
    grep -qx "$name" <<< "$kept_archives" && continue
    if grep -qx "$name" <<< "$stale_archives" || [[ $created < $day_ago ]]; then stale+=("$id $name"); fi
done <<< "$assets"

echo "$total files in $tag; keeping ${#kept_infos[@]} paths; ${#stale[@]} files to delete"
[ ${#stale[@]} -gt 0 ] || exit 0
printf '  %s\n' "${stale[@]#* }"
[ -z "${PRUNE_DRY:-}" ] || { echo "dry run: nothing deleted"; exit 0; }

# Narinfos are listed before archives, so a reader never finds a narinfo whose archive is gone. Deleting is paced,
# like uploading, to stay within GitHub's limits.
count=0
for entry in "${stale[@]}"; do
    id=${entry%% *}
    for attempt in 1 2 3 4 5; do
        gh api -X DELETE "repos/$repository/releases/assets/$id" >/dev/null && break
        echo "delete refused (attempt $attempt), waiting" >&2
        sleep $((attempt * 60))
    done
    count=$((count + 1))
    [ $((count % 20)) -ne 0 ] || sleep 15
done
echo "deleted $count files"
