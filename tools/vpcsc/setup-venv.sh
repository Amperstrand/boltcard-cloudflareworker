#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VENV_DIR="${VPCSC_VENV:-$REPO_ROOT/.wrangler/vpcsc-venv}"
REQ_FILE="$REPO_ROOT/tools/vpcsc/requirements.txt"

# What the rig imports, by script. `virtual_ntag424.py` imports
# virtualsmartcard, whose CryptoUtils imports Cryptodome; neither is in
# requirements.txt, and both are visible on some hosts only through the system
# packages. Checking the pinned three alone reported "ready" on a host where
# up.sh then failed on the other two (docs/research/VIRTUALIZED-RIG.md, 6.3).
PINNED_IMPORTS=(smartcard ndef Crypto)
HOST_IMPORTS=(Cryptodome virtualsmartcard)

imports_ok() {
  local mod
  for mod in "$@"; do
    "$VENV_DIR/bin/python3" -c "import $mod" >/dev/null 2>&1 || return 1
  done
  return 0
}

missing_imports() {
  local mod found=""
  for mod in "$@"; do
    if ! "$VENV_DIR/bin/python3" -c "import $mod" >/dev/null 2>&1; then
      found="$found $mod"
    fi
  done
  printf '%s' "${found# }"
}

mkdir -p "$(dirname "$VENV_DIR")"

if [ ! -x "$VENV_DIR/bin/python3" ]; then
  python3 -m venv --system-site-packages "$VENV_DIR"
fi

# Install the pinned requirements only if one of them is missing.
if ! imports_ok "${PINNED_IMPORTS[@]}"; then
  "$VENV_DIR/bin/pip" install --quiet --requirement "$REQ_FILE"
fi

# Readiness: every import the rig makes must succeed inside the built environment.
MISSING="$(missing_imports "${PINNED_IMPORTS[@]}" "${HOST_IMPORTS[@]}")"
if [ -n "$MISSING" ]; then
  {
    echo "ERROR: vpcsc venv is not ready: cannot import inside $VENV_DIR:$MISSING"
    echo "       smartcard, ndef and Crypto come from $REQ_FILE."
    echo "       Cryptodome and virtualsmartcard are not in it. They come with the host's"
    echo "       system packages (Debian/Ubuntu: python3-pycryptodome, python3-virtualsmartcard;"
    echo "       pip: pycryptodomex for Cryptodome) and reach this venv through --system-site-packages."
  } >&2
  exit 1
fi

echo "vpcsc venv ready: $VENV_DIR"
