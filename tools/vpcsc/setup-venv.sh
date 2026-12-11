#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VENV_DIR="${VPCSC_VENV:-$REPO_ROOT/.wrangler/vpcsc-venv}"
REQ_FILE="$REPO_ROOT/tools/vpcsc/requirements.txt"

mkdir -p "$(dirname "$VENV_DIR")"

if [ ! -x "$VENV_DIR/bin/python3" ]; then
  python3 -m venv --system-site-packages "$VENV_DIR"
fi

# Verify imports; install from requirements.txt only if any are missing.
if ! "$VENV_DIR/bin/python3" -c "import smartcard, ndef, Crypto" >/dev/null 2>&1; then
  "$VENV_DIR/bin/pip" install --quiet --requirement "$REQ_FILE"
fi

echo "vpcsc venv ready: $VENV_DIR"
