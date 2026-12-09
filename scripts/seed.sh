#!/usr/bin/env bash
set -euo pipefail

# seed.sh — apply the layered seed data to a remote Supabase project.
#
#   ./scripts/seed.sh dev              # common + dev → dev project
#   ./scripts/seed.sh production       # common + production → production
#   ./scripts/seed.sh dev --dry-run    # print the combined SQL, apply nothing
#
# `supabase db push` never runs seed files, on local or remote, so remote
# projects are seeded here instead. The SQL goes through the Supabase
# Management API with SUPABASE_ACCESS_TOKEN — no database password needed.
# Source the gitignored .envrc first (direnv does it automatically in an
# interactive shell).
#
# Local needs none of this: `npx supabase db reset` applies
# seeds/common + seeds/local itself, per config.toml's
# [db.seed].
#
# Every seed insert is idempotent (on conflict do nothing), so re-running
# against a database that already holds real data adds only what's missing.

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SEEDS_DIR="$PROJECT_DIR/supabase/seeds"

# Project refs come from the gitignored .envrc (see .envrc.example).
DEV_REF="${SUPABASE_DEV_REF:-}"
PROD_REF="${SUPABASE_PROD_REF:-}"

usage() {
  echo "Usage: $0 <dev|production> [--dry-run]" >&2
  exit 2
}

# --dry-run may appear anywhere; the first bare word is the environment.
ENV_NAME=""
DRY_RUN=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    -*)        usage ;;
    *)         [ -n "$ENV_NAME" ] && usage; ENV_NAME="$arg" ;;
  esac
done
[ -z "$ENV_NAME" ] && usage

case "$ENV_NAME" in
  dev)        PROJECT_REF="$DEV_REF";  LAYERS=(common dev) ;;
  production) PROJECT_REF="$PROD_REF"; LAYERS=(common production) ;;
  local)
    echo "Local is seeded by 'npx supabase db reset' — no need for this script." >&2
    exit 2 ;;
  *) usage ;;
esac
: "${PROJECT_REF:?Set SUPABASE_DEV_REF / SUPABASE_PROD_REF in .envrc (see .envrc.example), then source it}"

# 1. Concatenate the layers, in order, into one script.
SQL_FILE="$(mktemp -t seed-"$ENV_NAME"-XXXXXX.sql)"
trap 'rm -f "$SQL_FILE"' EXIT

FOUND=0
for layer in "${LAYERS[@]}"; do
  for f in "$SEEDS_DIR/$layer"/*.sql; do
    [ -e "$f" ] || continue   # a layer may legitimately be empty
    {
      echo "-- ─── ${layer}/$(basename "$f") ───"
      cat "$f"
      echo
    } >> "$SQL_FILE"
    FOUND=$((FOUND + 1))
  done
done

if [ "$FOUND" -eq 0 ]; then
  echo "No .sql files under ${LAYERS[*]} — nothing to apply." >&2
  exit 1
fi

if [ "$DRY_RUN" = true ]; then
  cat "$SQL_FILE"
  exit 0
fi

# 2. Confirm before touching production.
if [ "$ENV_NAME" = "production" ]; then
  echo "About to seed PRODUCTION ($PROJECT_REF) with $FOUND file(s): ${LAYERS[*]}"
  read -r -p "Type 'production' to continue: " CONFIRM
  if [ "$CONFIRM" != "production" ]; then
    echo "Aborted." >&2
    exit 1
  fi
fi

if [ -z "${SUPABASE_ACCESS_TOKEN:-}" ]; then
  echo "SUPABASE_ACCESS_TOKEN is not set — run 'source .envrc' first." >&2
  exit 1
fi

# 3. Send it. python3 does the JSON encoding (jq isn't installed here).
echo "Seeding $ENV_NAME ($PROJECT_REF) — $FOUND file(s): ${LAYERS[*]}"
PAYLOAD="$(python3 -c 'import json,sys; print(json.dumps({"query": open(sys.argv[1]).read()}))' "$SQL_FILE")"

HTTP_BODY="$(mktemp)"
trap 'rm -f "$SQL_FILE" "$HTTP_BODY"' EXIT
HTTP_CODE="$(curl -sS -o "$HTTP_BODY" -w '%{http_code}' \
  -X POST "https://api.supabase.com/v1/projects/$PROJECT_REF/database/query" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD")"

# The Management API answers a successful query with 201, not 200, and the
# body is an empty array because a file of INSERTs returns no rows. Accept
# any 2xx; a SQL error comes back as 4xx with a message in the body.
case "$HTTP_CODE" in
  2*) ;;
  *)
    echo "Seed failed (HTTP $HTTP_CODE):" >&2
    cat "$HTTP_BODY" >&2
    echo >&2
    exit 1 ;;
esac

echo "Seeded $ENV_NAME successfully (HTTP $HTTP_CODE)."
