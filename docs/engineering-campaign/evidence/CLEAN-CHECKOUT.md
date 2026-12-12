# Clean-checkout reproduction of the known-good commit

Purpose: prove that a reviewer can reproduce the campaign's gate from the recorded commit
with nothing but the repository — no pre-installed `node_modules`, no manual sync step and
the pnpm major that CI pins (CI uses pnpm 11; the campaign host runs pnpm 12).

## Record 1 — `campaign/integration@eaf32e5`

| Item | Value |
|---|---|
| Commit | `eaf32e5` (merge of unit B2) |
| Method | `git clone --branch campaign/integration <local repo>` into a scratch directory, `git checkout eaf32e5`, `npx --yes pnpm@11 install --frozen-lockfile`, then `bin/integration-gate.sh` (the campaign's standard gate, unchanged) |
| Package manager | pnpm 11.29.1, frozen lockfile, exit 0 in 2.4 s (Node 22.23.1) |
| typecheck | pass, 0.6 s |
| lint | pass without any manual stamp sync (the gate runs `scripts/sync-js-exports.mjs` first, as CI does) |
| unit tier | 2605 pass, 1 explicit skip (112 files), 15.0 s |
| Durable Object tier | 250 pass (2 files), 19.4 s |
| integration tier | 91 pass (9 files), 15.7 s |
| conformance vectors | pass |
| browser tier (local Worker) | 128 pass, 1 flaky (passed on retry), 15 skipped, 0 failed, 122.6 s |
| Whole gate | PASS in about 3 minutes |
| Evidence | `/root/handoffs/boltcard-campaign-2026-12/evidence/clean-clone-eaf32e5/` (install log, per-step logs, JSON reports) |

The one flaky browser test is the known `FLAKY-1` (operator card-audit assertion samples an
element's visibility once); it is tracked as a fix-up and is not new.

Not covered by this record: the GitHub Actions runner itself (no workflow run was triggered by
the campaign), real hardware, and any deployed environment.
