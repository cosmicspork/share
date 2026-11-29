#!/usr/bin/env bash
# Builds the Tracon plugin archive for one target:
#
#   scripts/plugin-pack.sh [x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu | aarch64-apple-darwin]
#
# into dist/share-<version>-<target>.tar.gz, holding tracon-plugin.toml,
# bin/share (the CLI, compiled for that target) and ui/ (the built page, which
# the node serves itself). Without a target it builds for this machine. The
# page must be built first (`just build-spa`).
set -euo pipefail
cd "$(dirname "$0")/.."

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) host=x86_64-unknown-linux-gnu ;;
  Linux-aarch64) host=aarch64-unknown-linux-gnu ;;
  Darwin-arm64) host=aarch64-apple-darwin ;;
  *) host= ;;
esac
target="${1:-$host}"
case "$target" in
  x86_64-unknown-linux-gnu) bun_target=bun-linux-x64 ;;
  aarch64-unknown-linux-gnu) bun_target=bun-linux-arm64 ;;
  aarch64-apple-darwin) bun_target=bun-darwin-arm64 ;;
  *) echo "plugin-pack: no plugin target for '${target:-this machine}'" >&2; exit 2 ;;
esac

version=$(sed -n 's/^version = "\(.*\)"$/\1/p' tracon-plugin.toml | head -1)
[ -f spa/dist/index.html ] || { echo "plugin-pack: build the page first (just build-spa)" >&2; exit 1; }

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/bin" dist
bun build --compile --target="$bun_target" cli/main.ts --outfile "$stage/bin/share" >&2
chmod 755 "$stage/bin/share"
cp tracon-plugin.toml "$stage/"
cp -R spa/dist "$stage/ui"
find "$stage/ui" -type f -exec chmod 644 {} +

out="dist/share-$version-$target.tar.gz"
tar -czf "$out" -C "$stage" tracon-plugin.toml bin ui
echo "$out"
