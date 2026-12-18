#!/usr/bin/env bash
set -euo pipefail

# Stop ONLY the virtual card process and transient pcscd unit started by up.sh.
# Never touches the system pcscd or any other lane's pcscd instance.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR="$REPO_ROOT/.wrangler/vpcsc"
UNIT_NAME="${VPCSC_UNIT:-pcscd-lane-bcw}"
CSOCK="${PCSCLITE_CSOCK_NAME:-/run/pcscd-lane-bcw.comm}"

SUDO=()
if [ "$(id -u)" -ne 0 ] && sudo -n true 2>/dev/null; then
  SUDO=(sudo -n)
fi

if [ -f "$STATE_DIR/unit.name" ]; then
  UNIT_NAME="$(cat "$STATE_DIR/unit.name")"
fi
if [ -f "$STATE_DIR/csock.path" ]; then
  CSOCK="$(cat "$STATE_DIR/csock.path")"
fi

if [ -f "$STATE_DIR/vcard.pid" ]; then
  VPID="$(cat "$STATE_DIR/vcard.pid")"
  if [ -n "$VPID" ] && kill -0 "$VPID" 2>/dev/null; then
    CMDLINE="$(tr '\0' ' ' < "/proc/$VPID/cmdline" 2>/dev/null || true)"
    if [[ "$CMDLINE" == *"virtual_ntag424.py"* ]]; then
      kill "$VPID" 2>/dev/null || true
      for _ in $(seq 1 20); do
        kill -0 "$VPID" 2>/dev/null || break
        sleep 0.1
      done
      if kill -0 "$VPID" 2>/dev/null; then
        kill -9 "$VPID" 2>/dev/null || true
      fi
    fi
  fi
  rm -f "$STATE_DIR/vcard.pid"
fi

if "${SUDO[@]}" systemctl is-active --quiet "${UNIT_NAME}.service" 2>/dev/null; then
  "${SUDO[@]}" systemctl stop "${UNIT_NAME}.service" || true
fi
"${SUDO[@]}" systemctl reset-failed "${UNIT_NAME}.service" 2>/dev/null || true

"${SUDO[@]}" rm -f "$CSOCK"
rm -f "$STATE_DIR/unit.name" "$STATE_DIR/csock.path"

# Verify nothing we started remains (anchored patterns: never match unrelated processes)
if pgrep -af '^[^ ]*python[0-9.]* [^ ]*virtual_ntag424\.py' >/dev/null 2>&1; then
  echo "WARNING: stray virtual_ntag424.py still running:" >&2
  pgrep -af '^[^ ]*python[0-9.]* [^ ]*virtual_ntag424\.py' >&2
  exit 1
fi
if pgrep -af '^/usr/sbin/pcscd .*\.wrangler/vpcsc/reader\.conf\.d' >/dev/null 2>&1; then
  echo "WARNING: stray lane pcscd still running:" >&2
  pgrep -af '^/usr/sbin/pcscd' >&2
  exit 1
fi

echo "vpcsc down: unit=${UNIT_NAME}.service stopped, socket=$CSOCK removed"
