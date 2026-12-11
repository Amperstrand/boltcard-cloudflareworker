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
| OBS-7 | Lane B1 finding B-F10, second cause found by the independent review: the BOLT 11 decoder in `utils/bolt11.ts` calls `@noble/secp256k1` recover/verify/sign without `{ prehash: false }` (the library prehashes by default), so the already-computed message hash is hashed again; together with the missing zero padding of the data part, the recovered payee is wrong for every real invoice and signature validation cannot succeed. Pinned by KNOWN DEFECT tests (`tests/conformance/bolt11PublishedKat.test.ts`), which assert the WRONG values on purpose and flip when fixed | `utils/bolt11.ts` (recover about :377, verify :382, sign :198; padding :365-368) | Impact depends on where `signatureValid` / the recovered payee is used (display only, or an authorization decision). Production fix with independent review is unit B2; until then treat invoice signature output of this Worker as unreliable. |
| OBS-4 | CONFIRMED by independent review (code path traced end to end; unit-level pin exists in `tests/conformance/sunNegatives.test.ts`): `GET /?p=<valid>&c=<16 chars with one non-hex>` answers 500 "Internal error" (`boltCardHelper.validateCmac` → `@ntag424/crypto hexToBytes` throws; `handlers/lnurlwHandler.ts` does not catch it), although audit #9's regression test (`tests/integration/auditRegression.test.ts:77`, all-non-hex `c`) passes with 400 | `boltCardHelper.ts`, `handlers/lnurlwHandler.ts` | Same defect class as audit #9 on a path the regression test does not reach. Needs reproduction, a regression test and a fix (lane C2/E2). Not yet confirmed by the orchestrator. |
| OBS-5 | CONFIRMED by independent review and by the orchestrator: the CSP is `script-src 'self'` (`index.ts:51`) but three templates still emit jsDelivr `<script>` tags (`templates/debugConsolePage.ts:187`, `templates/virtualCardPage.ts:220`, `templates/bulkWipePage.ts:9`) and `static/js/virtual-card-sim.js:3` keeps a CDN fallback loader for aes-js | templates, `static/js/virtual-card-sim.js` | The browser blocks these under the CSP (pages work on the vendored copies), so this is dead code plus CSP-violation noise and a false fallback — not an open injection. `AGENTS.md` says "no third-party CDN". Remove the CDN references (lane E2/E5). |
| OBS-6 | CONFIRMED by independent review: `tests/crypto-fuzz.test.ts` lines 169, 182, 195, 610 assert `expect([200, 403, 400]).toContain(resp.status)` in tests named "HTTP rejects …", so they pass when the tap is ACCEPTED; two injected mutants survived the pre-existing crypto suite | `tests/crypto-fuzz.test.ts` | Inadequate assertions in the crypto tests: a regression to "accept everything" would not fail them. Fix: exact status per case (lane B follow-up). Not yet confirmed by the orchestrator. |
