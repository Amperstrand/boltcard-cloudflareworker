#!/usr/bin/env bash
# Ledger model tests (lane C, unit C1) — runs against the real Durable Object
# through the full Worker pipeline (vitest-pool-workers).
#
#   bash tests/ledger/run-ledger-model.sh                      # fresh random seeds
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
if [ -n "${LEDGER_SEED:-}${LEDGER_STRICT:-}${LEDGER_NUM_RUNS:-}${LEDGER_STRESS:-}" ]; then
  case "${LEDGER_SEED:-}" in ''|*[!0-9]*) echo "LEDGER_SEED must be a decimal integer" >&2; exit 2;; esac
  case "${LEDGER_NUM_RUNS:-}" in ''|*[!0-9]*) echo "LEDGER_NUM_RUNS must be a decimal integer" >&2; exit 2;; esac
  printf 'export const LEDGER_ENV = { seed: %s, strict: %s, numRuns: %s, stress: %s };\n' \
    "${LEDGER_SEED:-null}" "${LEDGER_STRICT:-false}" "${LEDGER_NUM_RUNS:-null}" "${LEDGER_STRESS:-false}" > "$LOCAL"
fi

# One test file: at most two workers, so the run stays small on a shared host.
npx vitest run --config vitest.integration.config.js tests/integration/ledger/ledgerModel.test.ts --maxWorkers=2 "$@"
