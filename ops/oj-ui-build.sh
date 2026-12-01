#!/bin/bash
set -euo pipefail

if [[ $(id -un) != krypton-build ]]; then
    echo 'Run this worker with the OJ krypton-ops build command' >&2
    exit 1
fi
build_root=/var/lib/krypton-build
commit=${1:?missing UI commit}
base=${2:?missing backend commit}
if [[ ! $commit =~ ^[0-9a-f]{40}$ || ! $base =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Expected two full Git commit SHAs' >&2
    exit 2
fi
work=$(mktemp -d "$build_root/work/build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
git clone --quiet --no-checkout --no-local "$build_root/source.git" "$work/source"
git -C "$work/source" checkout --quiet --detach "$commit"
cd "$work/source"
lock=$(sha256sum bun.lock | cut -d ' ' -f 1)
seed="$build_root/dependencies/$lock"
test -d "$seed/node_modules/.bun" || { echo "Offline dependencies missing for $lock" >&2; exit 1; }
cp -R --reflink=auto --preserve=links,mode,timestamps "$seed/." .
node build/prepare.js
node ops/krypton-ops.mjs build --base "$base" --out "$build_root/artifacts/$commit"
