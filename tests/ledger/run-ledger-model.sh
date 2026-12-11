#!/usr/bin/env bash
# Ledger model tests (lane C, unit C1) — runs against the real Durable Object
# through the full Worker pipeline (vitest-pool-workers).
#
#   bash tests/ledger/run-ledger-model.sh                      # one fresh seed drives every randomized test
#   LEDGER_SEED=123456 bash tests/ledger/run-ledger-model.sh   # re-run a recorded seed
#   LEDGER_SEED=123456 LEDGER_NUM_RUNS=300 bash tests/ledger/run-ledger-model.sh
#   LEDGER_STRESS=1 bash tests/ledger/run-ledger-model.sh      # include the 1000-op stress batch
#   LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t FINDING
#       -> the finding reproductions assert the DOCUMENTED behaviour and
#          fail while the finding is open
#
# Extra arguments are passed to vitest (file filters, -t <pattern>).
#
# The workers pool does not forward host environment variables, so the knobs
# are handed over through an untracked ledgerEnv.local.ts (see ledgerEnv.ts).
# The file is removed when the run ends (also on failure/interrupt) — an
# `exec` here would skip the trap and leave the seed pinned for the next run.
set -euo pipefail
cd "$(dirname "$0")/../.."

LOCAL=tests/ledger/ledgerEnv.local.ts
cleanup() { rm -f "$LOCAL"; }
trap cleanup EXIT
if [ -e "$LOCAL" ]; then
  echo "refusing to overwrite $LOCAL (left behind by an interrupted run?) — delete it first" >&2
  exit 2
fi
# A knob is either unset/empty or a decimal integer (a value < 2^31 for the seed).
is_uint() { case "$1" in ''|*[!0-9]*) return 1;; esac; [ "$1" -lt 2147483648 ]; }
for knob in LEDGER_SEED LEDGER_NUM_RUNS; do
  value="${!knob:-}"
  if [ -n "$value" ] && ! is_uint "$value"; then
    echo "$knob must be a decimal integer below 2^31 (got '$value')" >&2
    exit 2
  fi
done
# A flag is on unless it is unset, empty or "0".
flag() { if [ -n "${1:-}" ] && [ "$1" != "0" ]; then echo true; else echo false; fi; }

printf 'export const LEDGER_ENV = { seed: %s, strict: %s, numRuns: %s, stress: %s };\n' \
  "${LEDGER_SEED:-null}" "$(flag "${LEDGER_STRICT:-}")" "${LEDGER_NUM_RUNS:-null}" "$(flag "${LEDGER_STRESS:-}")" > "$LOCAL"

# One test file: at most two workers, so the run stays small on a shared host.
npx vitest run --config vitest.integration.config.js tests/integration/ledger/ledgerModel.test.ts --maxWorkers=2 "$@"
