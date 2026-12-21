#!/bin/sh
# Build the local rerandomized-swap test mint image (npm run mint:build:rr):
# Nutshell with PR #1220 (NUT-03 PR #463), at a pinned commit.
set -eu
SHA=b7e5bf0e8130bae96dc0ec98b5da68243a440177
DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
git -C "$DIR" init -q
git -C "$DIR" fetch -q --depth 1 https://github.com/SatsAndSports/nutshell.git "$SHA"
git -C "$DIR" checkout -q FETCH_HEAD
test "$(git -C "$DIR" rev-parse HEAD)" = "$SHA"
docker build -f "$(dirname "$0")/../docker/nutshell-rr.Dockerfile" -t ppk-nutshell-rr:b7e5bf0 --label org.opencontainers.image.revision="$SHA" "$DIR"
