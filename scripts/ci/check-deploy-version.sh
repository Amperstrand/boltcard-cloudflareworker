#!/usr/bin/env bash
set -euo pipefail

TARGET_URL="${1:-}"
REV="${2:-}"
LABEL="${3:-Deploy}"

if [ "$#" -gt 3 ]; then
  printf '%s\n' "$LABEL health check failed: too many arguments (expected: <base-url> <expected-rev> [label])"
  exit 1
fi

if [ -z "$TARGET_URL" ]; then
  printf '%s\n' "$LABEL health check failed: missing target URL"
  exit 1
fi

BASE_URL="$TARGET_URL"
while [[ "$BASE_URL" == */ ]]; do
  BASE_URL="${BASE_URL%/}"
done

if [[ ! "$BASE_URL" =~ ^https://[^[:space:][:cntrl:]/\?#]+(/[^[:space:][:cntrl:]\?#]*)?$ ]]; then
  printf '%s\n' "$LABEL health check failed: invalid target URL '$TARGET_URL' (must be https://)"
  exit 1
fi

if [ -z "$REV" ]; then
  printf '%s\n' "$LABEL health check failed: could not determine expected git revision"
  exit 1
fi

if [[ "$REV" =~ [[:space:]] ]] || [[ "$REV" =~ [[:cntrl:]] ]]; then
  printf '%s\n' "$LABEL health check failed: invalid expected git revision"
  exit 1
fi

MAX_ATTEMPTS=10
RETRY_DELAY=5
printf '%s\n' "Checking $BASE_URL/status (expecting version=$REV, up to $MAX_ATTEMPTS attempts) ..."
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
ACTUAL_REV=""

for ((ATTEMPT = 1; ATTEMPT <= MAX_ATTEMPTS; ATTEMPT++)); do
  sleep "$RETRY_DELAY"
  : > "$BODY_FILE"
  if ! STATUS=$(curl -sS --connect-timeout 10 --max-time 30 -o "$BODY_FILE" -w "%{http_code}" "$BASE_URL/status"); then
    STATUS="000"
  fi
  if [ "$STATUS" != "200" ]; then
    printf '%s\n' "$LABEL health check failed on attempt $ATTEMPT/$MAX_ATTEMPTS: got HTTP $STATUS"
    cat "$BODY_FILE" || true
    exit 1
  fi
  if ! ACTUAL_REV=$(jq -sr 'if length == 1 and (.[0] | type) == "object" and (.[0].version | type) == "string" and (.[0].version | length) > 0 and (.[0].version | explode | all(. > 32 and . < 127)) then .[0].version else error("invalid") end' "$BODY_FILE" 2>/dev/null); then
    printf '%s\n' "$LABEL health check failed on attempt $ATTEMPT/$MAX_ATTEMPTS: unreadable /status body or missing jq"
    cat "$BODY_FILE" || true
    exit 1
  fi
  if [ "$ACTUAL_REV" = "$REV" ]; then
    printf '%s\n' "$LABEL health check passed (200, version=$ACTUAL_REV) on attempt $ATTEMPT/$MAX_ATTEMPTS"
    exit 0
  fi
  if [ "$ATTEMPT" -lt "$MAX_ATTEMPTS" ]; then
    printf '%s\n' "$LABEL health check attempt $ATTEMPT/$MAX_ATTEMPTS: expected version=$REV, got version=$ACTUAL_REV; retrying in ${RETRY_DELAY}s ..."
  fi
done

printf '%s\n' "$LABEL health check failed after $MAX_ATTEMPTS attempts: expected version=$REV, got version=${ACTUAL_REV:-<missing>}"
cat "$BODY_FILE" || true
exit 1
