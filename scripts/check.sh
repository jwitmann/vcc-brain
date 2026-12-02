#!/bin/sh

status=0
target=${1:-}

if [ "$#" -gt 1 ]; then
  printf '%s\n' 'Usage: bun run check [packages/<package>]' >&2
  exit 1
fi

if [ -n "$target" ]; then
  if [ ! -f "$target/tsconfig.check.json" ]; then
    printf 'Package check configuration not found: %s/tsconfig.check.json\n' "$target" >&2
    exit 1
  fi

  if ! bun x biome format "$target"; then
    bun x biome format --write "$target" || status=1
    status=1
  fi

  bun x biome lint "$target" || status=1
  bun x tsc --noEmit --project "$target/tsconfig.check.json" || status=1
  # Routine package checks skip the fsync-heavy recall-sqlite project
  # (spinning-disk bottleneck); full coverage runs via test:all and the
  # unskipped root check. Release and CI never set this flag.
  if [ -n "$SKIP_SQLITE" ]; then
    bun x vitest run --project unit "$target" || status=1
  else
    bun x vitest run "$target" || status=1
  fi

  exit "$status"
fi

if ! bun run format:check; then
  bun run format || status=1
  status=1
fi

bun run lint || status=1
bun run lint:md || status=1
bun run lint:dup || status=1
bun run typecheck || status=1
# SKIP_SQLITE=1 selects the fast unit-only suite for routine checks.
# Release (scripts/release.sh), CI, and pre-release verification run
# without it, which selects test:all.
if [ -n "$SKIP_SQLITE" ]; then
  bun run test || status=1
else
  bun run test:all || status=1
fi

exit "$status"
