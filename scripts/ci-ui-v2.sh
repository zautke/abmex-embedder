#!/usr/bin/env bash
# Fetch and build @abmex/ui-v2 where this package's devDependency link expects it.
#
# @abmex/ui-v2 is not on npm yet, so package.json links it from a sibling checkout
# (link:../abmex-ui-v2/packages/ui-v2). CI has no such checkout; this script creates
# it from the public design-system repository at a pinned commit and builds the
# package and its workspace dependencies. Delete this script and its workflow steps
# once @abmex/ui-v2 is published and the devDependency is a normal version.
set -euo pipefail

REPO="https://github.com/zautke/abmex-design-system.git"
REF="ceebab2e1c735be90e72f7deab7e2fd62934d651"   # feat/ui-v2-storybook, ui-v2 0.17.0
DEST=""

Usage() {
  cat <<USAGE
Usage: ci-ui-v2.sh -d <dir> [-r <commit>] [-u <repo url>]
  -d, --dest <dir>     directory to create the design-system checkout in (required)
  -r, --ref <commit>   commit to build (default: $REF)
  -u, --repo <url>     repository to fetch from (default: $REPO)
  -h, --help           show this help
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    -d|--dest) DEST="${2:-}"; shift 2 ;;
    -r|--ref)  REF="${2:-}";  shift 2 ;;
    -u|--repo) REPO="${2:-}"; shift 2 ;;
    -h|--help) Usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; Usage >&2; exit 2 ;;
  esac
done
[ -n "$DEST" ] || { echo "missing --dest" >&2; Usage >&2; exit 2; }
[ ! -e "$DEST" ] || { echo "$DEST already exists; refusing to overwrite it" >&2; exit 1; }

mkdir -p "$DEST"
cd "$DEST"
git init -q
git remote add origin "$REPO"
git fetch -q --depth 1 origin "$REF"
git checkout -q FETCH_HEAD

# The design system pins its own pnpm version in package.json ("packageManager").
PNPM_VERSION=$(node -p "require('./package.json').packageManager.split('@')[1]")
npx -y "pnpm@$PNPM_VERSION" install --frozen-lockfile
npx -y "pnpm@$PNPM_VERSION" --filter '@abmex/ui-v2...' build

[ -f packages/ui-v2/package.json ] && [ -d packages/ui-v2/dist ] \
  || { echo "ui-v2 build produced no dist" >&2; exit 1; }
echo "built @abmex/ui-v2 $(node -p "require('./packages/ui-v2/package.json').version") at $DEST/packages/ui-v2"
