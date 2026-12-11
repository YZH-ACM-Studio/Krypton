#!/bin/bash
set -euo pipefail

if [[ $(id -un) != krypton-build ]]; then
    echo 'Run this worker with the OJ krypton-ops build command' >&2
    exit 1
fi

link_seed_modules() {
    local src=$1
    local dst=$2
    local name base
    mkdir -p "$dst"
    shopt -s nullglob dotglob
    for item in "$src"/*; do
        base=${item##*/}
        case "$base" in
            .|..|.cache|.vite|.vite-temp|@hydrooj) continue ;;
        esac
        ln -s "$item" "$dst/$base"
    done
    shopt -u nullglob dotglob
}

build_root=/var/lib/krypton-build
commit=${1:?missing UI commit}
base=${2:?missing backend commit}
if [[ ! $commit =~ ^[0-9a-f]{40}$ || ! $base =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Expected two full Git commit SHAs' >&2
    exit 2
fi
work=$(mktemp -d "$build_root/work/build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
git clone --quiet --no-checkout --shared "$build_root/source.git" "$work/source"
if git -C "$work/source" show "$commit:packages/ui-next/vite.config.ts" 2>/dev/null | grep -q '@hydrooj/utils'; then
    git -C "$work/source" sparse-checkout init --cone
    git -C "$work/source" sparse-checkout set packages/ui-next packages/common framework/utils ops
    git -C "$work/source" checkout --quiet --detach "$commit"
    cd "$work/source"
    lock=$(sha256sum bun.lock | cut -d ' ' -f 1)
    seed="$build_root/dependencies/$lock"
    test -d "$seed/node_modules/.bun" || { echo "Offline dependencies missing for $lock" >&2; exit 1; }
    link_seed_modules "$seed/node_modules" node_modules
    link_seed_modules "$seed/packages/ui-next/node_modules" packages/ui-next/node_modules
    if [[ -d "$seed/packages/common/node_modules" ]]; then
        link_seed_modules "$seed/packages/common/node_modules" packages/common/node_modules
    fi
    if [[ -d "$seed/framework/utils/node_modules" ]]; then
        link_seed_modules "$seed/framework/utils/node_modules" framework/utils/node_modules
    fi
    cat > packages/ui-next/tsconfig.json <<'EOF'
{"compilerOptions":{"target":"es2022","lib":["esnext","DOM","DOM.Iterable"],"module":"ESNext","esModuleInterop":true,"moduleResolution":"bundler","jsx":"react-jsx","useDefineForClassFields":true,"experimentalDecorators":true,"baseUrl":".","paths":{"@/*":["./src/*"]}}}
EOF
    cat > packages/common/tsconfig.json <<'EOF'
{"compilerOptions":{"target":"es2022","lib":["esnext"],"module":"preserve","esModuleInterop":true,"moduleResolution":"bundler","jsx":"react-jsx","experimentalDecorators":true}}
EOF
    cat > framework/utils/tsconfig.json <<'EOF'
{"compilerOptions":{"target":"es2022","lib":["esnext"],"module":"preserve","esModuleInterop":true,"moduleResolution":"bundler","jsx":"react-jsx","experimentalDecorators":true}}
EOF
else
    git -C "$work/source" checkout --quiet --detach "$commit"
    cd "$work/source"
    lock=$(sha256sum bun.lock | cut -d ' ' -f 1)
    seed="$build_root/dependencies/$lock"
    test -d "$seed/node_modules/.bun" || { echo "Offline dependencies missing for $lock" >&2; exit 1; }
    cp -R --reflink=auto --preserve=links,mode,timestamps "$seed/." .
    node build/prepare.js
fi
node ops/krypton-ops.mjs build --base "$base" --out "$build_root/artifacts/$commit"
