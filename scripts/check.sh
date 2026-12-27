#!/usr/bin/env bash
# Publication safety checks use synthetic credentials and mocked transports.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
check_home="$(mktemp -d)"
trap 'rm -rf -- "$check_home"' EXIT
node_bin="$(command -v node)"
env -i HOME="$check_home" PATH=/usr/local/bin:/usr/bin:/bin TMPDIR="$check_home" TEMP="$check_home" TMP="$check_home" \
  LANG=C.UTF-8 LC_ALL=C.UTF-8 "$node_bin" --test \
  scripts/test-story-guard.mjs scripts/test-news-diagnostics.mjs scripts/test-ev-collect.mjs scripts/test-pages-artifact.mjs tests/telegram-post.test.mjs tests/telegram-queue.test.mjs
env -i HOME="$check_home" PATH=/usr/local/bin:/usr/bin:/bin TMPDIR="$check_home" TEMP="$check_home" TMP="$check_home" \
  LANG=C.UTF-8 LC_ALL=C.UTF-8 "$node_bin" scripts/tests-collect.mjs
