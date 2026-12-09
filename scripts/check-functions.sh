#!/usr/bin/env bash
# Typecheck every Edge Function with Deno.
#
# Why the copy: `deno check` run from the repo root resolves the bare npm
# specifiers the functions import (npm:@supabase/supabase-js@2) against the
# project's node_modules, and with --node-modules-dir=auto it takes ownership
# of that directory — on 2026-09-19 that deleted `typescript` and much of the
# tree, after which `npx tsc` silently fetched an unrelated tsc@2.0.4 from the
# registry. Checking a copy in a temp directory cannot touch the real one.
#
# Deno itself is not a project dependency: install it once with
#   curl -fsSL https://deno.land/install.sh | sh
# or let this script fall back to `npx deno@2`.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cp -r "$repo/supabase" "$work/"
cd "$work"

if command -v deno >/dev/null 2>&1; then
  deno check supabase/functions/*/index.ts "$@"
elif [ -x "$HOME/.deno/bin/deno" ]; then
  "$HOME/.deno/bin/deno" check supabase/functions/*/index.ts "$@"
else
  echo "deno not found; falling back to npx deno@2" >&2
  npx --yes deno@2 check supabase/functions/*/index.ts "$@"
fi
