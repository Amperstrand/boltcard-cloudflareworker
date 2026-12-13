#!/usr/bin/env bash
# Stub pip of a vpcsc venv, for tests/vpcsc.
#
# Records the call in $STUB_VPCSC_STATE_DIR/pip.log and installs nothing. When
# the test left $STUB_VPCSC_STATE_DIR/after-install.txt, its module list becomes
# what the venv's interpreter can import afterwards: the effect of an install
# that succeeded, without a package index.
set -u

state="${STUB_VPCSC_STATE_DIR:?STUB_VPCSC_STATE_DIR is not set}"
printf '%s\n' "$*" >> "$state/pip.log"
if [ -f "$state/after-install.txt" ]; then
  cp "$state/after-install.txt" "$state/modules.txt"
fi
exit 0
