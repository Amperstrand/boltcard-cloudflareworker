#!/usr/bin/env bash
set -euo pipefail

# Start a lane-private pcscd (transient systemd unit, nothing under /etc)
# and the virtual NTAG 424 card process on port 35990 (0x8CB6).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR="$REPO_ROOT/.wrangler/vpcsc"
CONF_DIR="$STATE_DIR/reader.conf.d"
UNIT_NAME="${VPCSC_UNIT:-pcscd-lane-bcw}"
CSOCK="${PCSCLITE_CSOCK_NAME:-/run/pcscd-lane-bcw.comm}"
VPCD_PORT="${VPCSC_PORT:-35990}"
VPCD_PORT_HEX="$(printf '0x%04X' "$VPCD_PORT")"
VPCD_DRIVER="${VPCSC_DRIVER:-/usr/lib/pcsc/drivers/serial/libifdvpcd.so}"
URL_BASE="${VPCSC_URL_BASE:-http://127.0.0.1:8896}"
ERROR_MODEL="${VPCSC_ERROR_MODEL:-none}"
VENV_PY="${VPCSC_VENV:-$REPO_ROOT/.wrangler/vpcsc-venv}/bin/python3"

SUDO=()
STARTED_VIA_SUDO=0
if [ "$(id -u)" -ne 0 ] && sudo -n true 2>/dev/null; then
  SUDO=(sudo -n)
  STARTED_VIA_SUDO=1
fi

if [ ! -x "$VENV_PY" ]; then
  bash "$REPO_ROOT/tools/vpcsc/setup-venv.sh"
fi

if [ ! -e "$VPCD_DRIVER" ]; then
  echo "ERROR: vpcd driver not found at $VPCD_DRIVER" >&2
  exit 1
fi

if ! ss -V >/dev/null 2>&1; then
  echo "ERROR: ss (iproute2) is needed to wait for the vpcd listener on port $VPCD_PORT" >&2
  exit 1
fi

mkdir -p "$CONF_DIR"
rm -f "$CONF_DIR"/*

# Render primary reader config
sed \
  -e "s|__VPCD_PORT_HEX__|$VPCD_PORT_HEX|g" \
  -e "s|__VPCD_DRIVER__|$VPCD_DRIVER|g" \
  "$REPO_ROOT/tools/vpcsc/reader.conf.template" > "$CONF_DIR/vpcd-bcw"

# Launcher error model: multiple_readers adds a second vpcd reader on port+1
if [ "$ERROR_MODEL" = "multiple_readers" ]; then
  SECOND_PORT=$((VPCD_PORT + 1))
  SECOND_PORT_HEX="$(printf '0x%04X' "$SECOND_PORT")"
  sed \
    -e "s|Virtual PICC bcw vpcd|Virtual PICC bcw-secondary vpcd|g" \
    -e "s|__VPCD_PORT_HEX__|$SECOND_PORT_HEX|g" \
    -e "s|__VPCD_DRIVER__|$VPCD_DRIVER|g" \
    "$REPO_ROOT/tools/vpcsc/reader.conf.template" > "$CONF_DIR/vpcd-bcw-2"
fi

# Stop any prior instance of our own unit cleanly
if "${SUDO[@]}" systemctl is-active --quiet "${UNIT_NAME}.service" 2>/dev/null; then
  "${SUDO[@]}" systemctl stop "${UNIT_NAME}.service" || true
fi
"${SUDO[@]}" systemctl reset-failed "${UNIT_NAME}.service" 2>/dev/null || true
"${SUDO[@]}" rm -f "$CSOCK"

# Start transient systemd unit for lane-private pcscd (never touches USB readers
# or /etc; systemd-socket-activate passes LISTEN_FDS=1 on $CSOCK so pcscd does
# not collide with /run/pcscd/pcscd.comm).
PCSCD_CMD=(/usr/sbin/pcscd --foreground -c "$CONF_DIR")
if [ "$STARTED_VIA_SUDO" = 1 ]; then
  PCSCD_CMD+=(--disable-polkit)
fi

"${SUDO[@]}" systemd-run \
  --unit="$UNIT_NAME" \
  --description="Lane-private pcscd for boltcard-cloudflareworker ($UNIT_NAME)" \
  --property="Environment=PCSCLITE_CSOCK_NAME=$CSOCK" \
  --property="Environment=PCSCLITE_FILTER_IGNORE_READER_NAMES=Cherry:ACS:OMNIKEY:Gemalto" \
  /bin/systemd-socket-activate -l "$CSOCK" -- \
  "${PCSCD_CMD[@]}" >/dev/null

# Wait for pcscd socket
for _ in $(seq 1 50); do
  if [ -S "$CSOCK" ]; then
    break
  fi
  sleep 0.1
done

if [ ! -S "$CSOCK" ]; then
  echo "ERROR: pcscd socket $CSOCK did not appear" >&2
  "${SUDO[@]}" systemctl status "${UNIT_NAME}.service" --no-pager >&2 || true
  exit 1
fi

if [ "$STARTED_VIA_SUDO" = 1 ]; then
  "${SUDO[@]}" chmod a+rw "$CSOCK"
fi

echo "$UNIT_NAME" > "$STATE_DIR/unit.name"
echo "$CSOCK" > "$STATE_DIR/csock.path"

# Trigger socket activation so systemd-socket-activate spawns pcscd and loads libifdvpcd
PCSCLITE_CSOCK_NAME="$CSOCK" "$VENV_PY" -c "from smartcard.System import readers; readers()" >/dev/null 2>&1 || true

# Launcher error model: reader_disconnected leaves vpcd without a card process
if [ "$ERROR_MODEL" = "reader_disconnected" ]; then
  rm -f "$STATE_DIR/vcard.pid"
  echo "vpcsc up (error_model=reader_disconnected): unit=${UNIT_NAME}.service csock=$CSOCK (no virtual card started)"
  exit 0
fi

CARD_MODEL="$ERROR_MODEL"
if [ "$ERROR_MODEL" = "multiple_readers" ] || [ "$ERROR_MODEL" = "pcscd_restart" ]; then
  CARD_MODEL="none"
fi

# Wait for libifdvpcd to bind its TCP listener on $VPCD_PORT (without connecting,
# so we do not perturb vpcd's single-slot accept state).
for _ in $(seq 1 50); do
  if ss -ltn "sport = :$VPCD_PORT" 2>/dev/null | grep -q ":$VPCD_PORT"; then
    break
  fi
  sleep 0.1
done

if ! ss -ltn "sport = :$VPCD_PORT" 2>/dev/null | grep -q ":$VPCD_PORT"; then
  echo "ERROR: nothing listens on 127.0.0.1:$VPCD_PORT: the lane-private pcscd did not start $VPCD_DRIVER, so the virtual card can never attach" >&2
  "${SUDO[@]}" systemctl status "${UNIT_NAME}.service" --no-pager >&2 || true
  "${SUDO[@]}" journalctl --no-pager -n 20 -u "${UNIT_NAME}.service" >&2 || true
  exit 1
fi

nohup "$VENV_PY" "$REPO_ROOT/tools/vpcsc/virtual_ntag424.py" \
  --url-base "$URL_BASE" \
  --port "$VPCD_PORT" \
  --error-model "$CARD_MODEL" \
  > "$STATE_DIR/vcard.log" 2>&1 &
VCARD_PID=$!
echo "$VCARD_PID" > "$STATE_DIR/vcard.pid"

# Wait for virtual_ntag424.py to attach and for pcscd to detect card presence
for _ in $(seq 1 30); do
  if ! kill -0 "$VCARD_PID" 2>/dev/null; then
    echo "ERROR: virtual_ntag424.py exited prematurely:" >&2
    cat "$STATE_DIR/vcard.log" >&2 || true
    exit 1
  fi
  if PCSCLITE_CSOCK_NAME="$CSOCK" "$VENV_PY" -c "
from smartcard.System import readers
rlist = readers()
if not rlist:
    raise SystemExit(1)
c = rlist[0].createConnection()
c.connect()
c.disconnect()
" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

echo "vpcsc up: unit=${UNIT_NAME}.service csock=$CSOCK vcard_pid=$VCARD_PID port=$VPCD_PORT error_model=$ERROR_MODEL"
