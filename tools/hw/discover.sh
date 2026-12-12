#!/usr/bin/env bash
set -euo pipefail

# H0 Read-Only Hardware & Lab Discovery
# Lists USB devices, pcscd instances, PC/SC readers (list-only, no card connect
# or APDU), ADB devices (serials redacted), labgrid exporter summary, vpcd
# drivers, and bolty binaries. Never writes to any card or restarts any daemon.

redact_ips() {
  sed -E 's/\b([0-9]{1,3}\.){3}[0-9]{1,3}\b/<REDACTED_IP>/g'
}

echo "=== H0 READ-ONLY DISCOVERY ==="
echo "Date (UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "Host: $(hostname)"
echo

echo "--- 1. USB Devices (lsusb) ---"
if command -v lsusb >/dev/null 2>&1; then
  lsusb | redact_ips
else
  echo "(lsusb not installed)"
fi
echo

echo "--- 2. System pcscd State ---"
systemctl is-active pcscd.service pcscd.socket 2>&1 || true
systemctl show pcscd.service -p MainPID -p ActiveState -p SubState -p ExecStart 2>&1 || true
echo "Running pcscd processes:"
pgrep -af '^/usr/sbin/pcscd' || echo "(none)"
echo

echo "--- 3. pcscd Lane Instances ---"
systemctl list-units 'pcscd-lane@*' --all --no-pager 2>&1 || true
if [ -d /etc/reader.conf.d.lanes ]; then
  echo "Contents of /etc/reader.conf.d.lanes:"
  ls -la /etc/reader.conf.d.lanes/
  for d in /etc/reader.conf.d.lanes/*; do
    if [ -d "$d" ]; then
      echo "  $d: $(ls -A "$d" | tr '\n' ' ')"
    fi
  done
else
  echo "(/etc/reader.conf.d.lanes not present)"
fi
echo

echo "--- 4. System pcscd Reader List (list-only, no card connect) ---"
python3 - <<'PY' 2>&1 || true
try:
    from smartcard.System import readers
    rlist = readers()
    if not rlist:
        print("(no readers reported by system pcscd)")
    else:
        for i, r in enumerate(rlist):
            print(f"  [{i}] {r}")
except Exception as e:
    print(f"(pyscard reader list unavailable: {e})")
PY
echo

echo "--- 5. vpcd Drivers ---"
ls -la /usr/lib/pcsc/drivers/serial/libifdvpcd* /usr/local/lib/pcsc/drivers/serial/libifdvpcd* 2>&1 || true
echo

echo "--- 6. ADB Devices (serials redacted) ---"
if command -v adb >/dev/null 2>&1; then
  adb devices -l 2>&1 | awk '
    /^List of devices/ { print; next }
    NF == 0 { next }
    {
      $1 = "<REDACTED_SERIAL>"
      print
    }
  ' | redact_ips
else
  echo "(adb not installed)"
fi
echo

echo "--- 7. Labgrid Exporter Summary ---"
if [ -r /etc/labgrid/exporter-nfc.yaml ]; then
  echo "File: /etc/labgrid/exporter-nfc.yaml"
  # Print top-level resource group names and resource types only (no serials/IPs)
  awk '/^[a-zA-Z0-9_-]+:/ { print } /^[[:space:]]+[A-Z][a-zA-Z0-9]+:/ { print }' /etc/labgrid/exporter-nfc.yaml | redact_ips
else
  echo "(/etc/labgrid/exporter-nfc.yaml not readable)"
fi
echo

echo "--- 8. bolty Binaries ---"
for bin in bolty-cli bolty-verify; do
  if command -v "$bin" >/dev/null 2>&1; then
    echo "  PATH: $(command -v "$bin")"
  fi
done
find /root/.cargo-target /root/src/bolty-rs/target -maxdepth 3 -type f \( -name 'bolty-cli' -o -name 'bolty-verify' \) 2>/dev/null | sort || true
echo "=== END DISCOVERY ==="
