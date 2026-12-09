#!/usr/bin/env bash
set -euo pipefail

# upload-media.sh — put the seed data's files into a project's storage.
#
#   ./scripts/upload-media.sh local        # the local stack (after `supabase db reset`)
#   ./scripts/upload-media.sh dev          # the dev project
#   ./scripts/upload-media.sh production   # production
#
# The seed SQL (supabase/seeds) names photos by their storage path, but SQL
# can't put a file in a bucket. This does: every file under
# supabase/seeds/media/<bucket>/ is uploaded to <bucket> at the same path,
# replacing what is there, so it is safe to run again. Run it before (or
# right after) seeding, or the pages show empty photo frames.
#
# Local: `supabase db reset` empties storage, so run this after every reset.
# Remote: needs SUPABASE_ACCESS_TOKEN (source .envrc) to fetch the project's
# service role key.

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MEDIA_DIR="$PROJECT_DIR/supabase/seeds/media"

# Project refs come from the gitignored .envrc (see .envrc.example).
DEV_REF="${SUPABASE_DEV_REF:-}"
PROD_REF="${SUPABASE_PROD_REF:-}"

case "${1:-}" in
  local)
    eval "$(cd "$PROJECT_DIR" && npx supabase status -o env 2>/dev/null | grep -E '^(API_URL|SERVICE_ROLE_KEY)=')"
    BASE_URL="$API_URL"
    KEY="$SERVICE_ROLE_KEY"
    ;;
  dev|production)
    REF=$([ "$1" = dev ] && echo "$DEV_REF" || echo "$PROD_REF")
    : "${REF:?Set SUPABASE_DEV_REF / SUPABASE_PROD_REF in .envrc (see .envrc.example)}"
    : "${SUPABASE_ACCESS_TOKEN:?Source .envrc first: SUPABASE_ACCESS_TOKEN is not set}"
    BASE_URL="https://$REF.supabase.co"
    KEY=$(curl -fsS -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
      "https://api.supabase.com/v1/projects/$REF/api-keys?reveal=true" |
      python3 -c "import json,sys; print(next(k['api_key'] for k in json.load(sys.stdin) if k['name'] == 'service_role'))")
    if [ "$1" = production ]; then
      read -r -p "Upload the seed media to PRODUCTION ($REF)? [y/N] " answer
      [ "$answer" = y ] || { echo "Nothing uploaded."; exit 1; }
    fi
    ;;
  *)
    echo "Usage: $0 <local|dev|production>" >&2
    exit 2 ;;
esac

content_type() {
  case "${1##*.}" in
    webp) echo image/webp ;; jpg|jpeg) echo image/jpeg ;; png) echo image/png ;; svg) echo image/svg+xml ;;
    gif) echo image/gif ;; mp4) echo video/mp4 ;; webm) echo video/webm ;; *) echo application/octet-stream ;;
  esac
}

COUNT=0
while IFS= read -r -d '' file; do
  relative="${file#"$MEDIA_DIR"/}"
  bucket="${relative%%/*}"
  path="${relative#*/}"
  curl -fsS -o /dev/null -X POST "$BASE_URL/storage/v1/object/$bucket/$path" \
    -H "Authorization: Bearer $KEY" -H "apikey: $KEY" \
    -H "Content-Type: $(content_type "$file")" -H "x-upsert: true" \
    --data-binary "@$file"
  COUNT=$((COUNT + 1))
done < <(find "$MEDIA_DIR" -type f ! -name '*.md' -print0)

echo "Uploaded $COUNT files to $1."
