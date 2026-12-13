#!/usr/bin/env bash
# Stub interpreter of a vpcsc venv, for tests/vpcsc.
#
# Answers `python3 -c "import a, b"` the way the real interpreter answers it:
# exit 0 when every module named is listed in $STUB_VPCSC_STATE_DIR/modules.txt,
# exit 1 with a ModuleNotFoundError line for each module that is not. Anything
# else on the command line is refused, so that a script which starts to use the
# interpreter for more than import checks is noticed.
set -u

state="${STUB_VPCSC_STATE_DIR:?STUB_VPCSC_STATE_DIR is not set}"
if [ "$#" -ne 2 ] || [ "$1" != "-c" ]; then
  echo "stub venv python3: only '-c <import list>' is supported, got: $*" >&2
  exit 97
fi
present=" $(tr '\n' ' ' < "$state/modules.txt")"
status=0
for word in $(printf '%s\n' "$2" | tr ',' ' '); do
  [ "$word" = "import" ] && continue
  case "$present" in
    *" $word "*) ;;
    *)
      echo "ModuleNotFoundError: No module named '$word'" >&2
      status=1
      ;;
  esac
done
exit $status
