# SECURITY-FINDINGS — campaign log

Audit of record for the tap/withdraw crypto and LNURL flow: `docs/security-audit-2026-11-13.md`
(fixed #12 and #9; owner-decision items #20, #10, #18, #13 behind default-OFF flags; #19 accepted;
#4 contained). That posture is not changed by this campaign.

This file logs what the campaign finds. Every confirmed defect gets: a minimal local regression test,
a severity, a root cause, a fix, an independent review, and proof that existing behaviour is intact.
A passing scanner is not evidence of security.

Severity scale: `critical` (direct loss of funds or unauthenticated privileged write) · `high` ·
`medium` · `low` · `info` (hardening, documentation).

## Findings

| ID | Severity | Area | Finding | Status | Regression test | Review |
|---|---|---|---|---|---|---|
| — | — | — | none recorded yet | — | — | — |

## Observations to triage (not yet confirmed defects)

| ID | Observed | Where | Why it matters |
|---|---|---|---|
| OBS-1 | The browser test suite defaults to the production base URL and performs financial operations (top-up, charge, refund) | `playwright.config.ts` | A developer or agent running `npx playwright test` with no environment set mutates live state. Tracked as A1 / D-004. **Resolved in 6fd6ba1**: unset, empty or malformed target, or a non-loopback host without `PLAYWRIGHT_ALLOW_REMOTE=1`, refuses before any test runs; verified (unset → rc 1, zero tests; interlock is an exact `1`). Independently reviewed with unit A1. |
| OBS-2 | The fake-invoice handler calls an external currency-conversion service for fiat rails | `handlers/fakeInvoiceHandler.ts` (`convertSatsToCurrency`) | Outbound request from a payment path; needs review of URL restriction, timeout, failure mode and privacy. Lane E2. |
| OBS-3 | Development defaults (public deterministic issuer key, demo operator PIN `1234`, `__TEST_OPERATOR_SESSION` bypass) | `wrangler.toml`, auth middleware | Must never silently become accepted production credentials. Lane E2. |
