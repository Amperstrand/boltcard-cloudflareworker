#!/usr/bin/env bash
# Stub system interpreter, for tests/vpcsc.
#
# Knows one command, `python3 -m venv --system-site-packages <dir>`: records it
# in $STUB_VPCSC_STATE_DIR/venv.log and gives <dir>/bin the two stubs of a venv
# (venv-python3.sh and venv-pip.sh beside this file). Every other invocation is
# refused, so that nothing a script under test runs reaches a real interpreter
# or, through it, the network.
set -u

state="${STUB_VPCSC_STATE_DIR:?STUB_VPCSC_STATE_DIR is not set}"
here="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd -P)"
if [ "$#" -eq 4 ] && [ "$1" = "-m" ] && [ "$2" = "venv" ] && [ "$3" = "--system-site-packages" ]; then
  printf '%s\n' "$*" >> "$state/venv.log"
  mkdir -p "$4/bin"
  ln -sf "$here/venv-python3.sh" "$4/bin/python3"
  ln -sf "$here/venv-pip.sh" "$4/bin/pip"
  exit 0
fi
echo "stub system python3: only '-m venv --system-site-packages <dir>' is supported, got: $*" >&2
exit 97
