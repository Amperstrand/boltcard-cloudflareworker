#!/usr/bin/env bash
# Stub `node` that stands for a model bridge which refused to start, for tests/vpcsc.
#
# Does what tools/ntag424/vpcd-bridge.mjs does when it refuses: one line on
# standard error and exit status 2, and nothing on standard output. Records the
# command line it was given as one JSON array per line in
# $STUB_VPCSC_STATE_DIR/bridge-argv.log, as node-bridge.sh does.
set -u

state="${STUB_VPCSC_STATE_DIR:?STUB_VPCSC_STATE_DIR is not set}"
python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "$@" >> "$state/bridge-argv.log"
echo "stub bridge: refusing to start" >&2
exit 2
