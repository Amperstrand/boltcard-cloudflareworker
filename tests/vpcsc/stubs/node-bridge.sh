#!/usr/bin/env bash
# Stub `node`, standing in for tools/ntag424/vpcd-bridge.mjs, for tests/vpcsc.
#
# Records the command line it is given as one JSON array per line in
# $STUB_VPCSC_STATE_DIR/bridge-argv.log, and answers every line of standard input
# the way the bridge answers a "uid" request. No card model runs: a test sees
# the command line the script under test builds, and nothing else.
set -u

state="${STUB_VPCSC_STATE_DIR:?STUB_VPCSC_STATE_DIR is not set}"
python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "$@" >> "$state/bridge-argv.log"
while IFS= read -r _line; do
  printf '{"ok":true,"hex":"04B10000000001"}\n'
done
