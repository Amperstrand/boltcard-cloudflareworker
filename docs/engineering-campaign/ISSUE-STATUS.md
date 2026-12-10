# ISSUE-STATUS — disposition of every open issue

Dispositions: `implemented` · `verified` · `obsolete` · `postponed` · `blocked` · `owner decision` ·
`in progress` · `open`. An issue is only marked implemented or verified when a test on the integration
branch demonstrates it. Nothing is closed automatically because a branch contains an attempt.

| # | Title | State at campaign start | Disposition | Evidence / note |
|---|---|---|---|---|
| 64 | worker local-rig contract | open | in progress | The contract itself was verified in October (lifecycle probe 25/25, local browser suite green). Still open because the rig contract hard-codes port 8787 and the browser suite cannot start from a clean checkout. A1 landed on the integration branch (Playwright server port follows the target, suite fails closed without one, `npm run dev` + `npm run test:e2e:local`); F1 (virtual PC/SC in-repo) closes the remaining gap. |
| 65 | boltcard vertical test rig — local offline verification lane (cross-link) | open | in progress | Round-trip acceptance PASS on 2026-10-18 (emulated card → pcscd → bolty-rs verify → local Worker 200 / tamper 403). The rig lives outside the repository (`boltcard-rig`); F1 brings it in so it is reproducible from a clean checkout. |
| 69 | Known-good stamp main@4565f3b | open | superseded | Superseded by `BASELINE.md` at f6c4cbe (2637 vitest + 129 browser tests green). Propose closing with a pointer to the new stamp once the integration branch is green. |
| 52 | proxy.psbt.me — revive or retire | open | owner decision | Parked by the campaign. A migration/retirement options note is prepared without touching live infrastructure. |
| 50 | Bulk-dismiss 13 dev-scope Dependabot alerts | open | owner decision | Needs owner UI action. E3 reviews each alert and records which are runtime, dev-only, build-pipeline or unreachable. |
| 37 | QR code payment links (no NFC) | open | open | D4. |
| 36 | card expiry / age-out for unused balances | open | owner decision (policy) + D3 | Any implementation must be flag-gated, default off, with auditable transitions and no silent balance loss. |
| 35 | audit trail CSV/JSON export for accounting | open | open | C5. |
| 34 | operator shift handoff / close-of-shift report | open | open | C6. |
| 33 | USB keyboard-wedge input to POS terminal | open | open | `pos.js` has a UI toggle but no keyboard listener (AGENTS.md). D1. |
| 16 | real Lightning integration (CLN/LND) | open, historically postponed | postponed (product decision) | Local contract tests of the adapters are in scope (B3); activating production Lightning is not. |
| 15 | cardholder PWA with push notifications | open | open | D6. |
| 14 | fiat rail display on POS terminal | open | open | Fiat-rail code and unit tests exist; the gap between the issue and the implementation is being established (D5). |
| 3 | SSH 2FA via NTAG424 NFC card | open | open | Threat model first; compare with established standards (FIDO2/WebAuthn, TOTP) before any implementation. Low priority. |

## Pull requests open at campaign start

| # | Title | Disposition | Note |
|---|---|---|---|
| 113 | bump the dev-minor group (4 updates) | review | E3 |
| 114 | bump valibot 1.5.0 → 1.6.0 | review | E3 |
| 115 | bump @noble/hashes 2.4.0 → 2.5.0 | review | E3 (runtime dependency) |
