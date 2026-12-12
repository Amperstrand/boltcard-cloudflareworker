# ISSUE-STATUS — disposition of every open issue

Dispositions: `implemented` · `verified` · `obsolete` · `postponed` · `blocked` · `owner decision` ·
`in progress` · `open`. An issue is only marked implemented or verified when a test on the integration
branch demonstrates it. Nothing is closed automatically because a branch contains an attempt.

State at 2026-12-12 04:06Z, on `campaign/integration` (known-good `871aaec`).
The open list was re-read from GitHub at 04:06Z: the fourteen issues below, unchanged, and four pull requests
(#113 open; #114, #115 and #116 merged).

| # | Title | Disposition | Evidence / note |
|---|---|---|---|
| 64 | worker local-rig contract | in progress — worker side verified | A local, offline Worker starts from a clean checkout with `npm run dev` (unit A1: `dev:up`, `dev:down`, `dev:status`, `dev:reset`, free-port selection, health check), and the browser suite runs against it without the hard-coded port 8787 (`npm run test:e2e:local`: 129 pass / 0 fail / 0 flaky in every gate since; clean-clone proof in `evidence/CLEAN-CHECKOUT.md`). The contract table in the issue still names a LAN address and port 8787 and was not rewritten. **Not re-run:** the bolty-rs verification leg (the external rig in `/root/src/boltcard-rig` needs the bolty-rs binaries built). |
| 65 | boltcard vertical test rig — local offline verification lane | in progress — card, reader and Worker legs verified in-repo | Unit F1 brought the rig into the repository (`tools/vpcsc`): a virtual NTAG 424 over vsmartcard `vpcd`, a lane-private `pcscd`, and a round-trip of 15 phases including nine error models against a local Worker, re-verified by the orchestrator (`evidence/F/H0-INVENTORY.md`, `docs/HARDWARE-TESTING.md`). It proves NDEF reading through the real reader stack; it does not run bolty-rs and does not model key change. See bolty-rs#101. |
| 69 | Known-good stamp main@4565f3b | superseded | `BASELINE.md` at f6c4cbe and the campaign's known-good record supersede the stamp: every known-good commit on `campaign/integration` has passed the full integration gate (typecheck, lint, unit, Durable Object, integration, vectors, fault suite, browser). Propose closing with a pointer to `tasks.json` (`known_good`). |
| 52 | proxy.psbt.me — revive or retire | owner decision | Parked by the campaign; no options note was written and no live infrastructure was touched. Relevant since: the relay paths gained fault scenarios (external-service failures) and a Cashu card tap that answered 500 on every healthy card was fixed (FAULT-FINDING-5, also on main). |
| 50 | Bulk-dismiss 13 dev-scope Dependabot alerts | owner decision | Needs owner UI action; automation lacks the scope. The dependency review (unit E3) ran: `pnpm audit` reports 0 runtime and 2 dev-only high advisories (`zod` through `@cloudflare/vitest-pool-workers`, `ws` through miniflare and wrangler); the earlier `undici` and `sharp` advisories are resolved by the overrides in `pnpm-workspace.yaml`. See `DEPENDENCY-REVIEW.md`. |
| 37 | QR code payment links (no NFC) | open | Not started. The mission's constraints still apply: safe authorization, expiration and operation-specific semantics before any implementation. |
| 36 | card expiry / age-out for unused balances | owner decision (policy) | Not started. Any implementation must be flag-gated, default off, with auditable transitions and no silent balance loss. |
| 35 | audit trail CSV/JSON export for accounting | open — a route exists, untested | `GET /operator/audit/export` is registered behind the operator session, and no test refers to it by path or by handler name (`ROUTE-INVENTORY.md`). A consistent snapshot, totals reconciled against the ledger and CSV formula-injection protection are not established. |
| 34 | operator shift handoff / close-of-shift report | in progress | `GET /operator/shift/report` exists and is untested (`ROUTE-INVENTORY.md`). The shift summary itself lost updates under concurrent top-ups (ledger finding F7): fixed by unit C2b (appended shift records, derived on read), and the independent review of C2b approved with follow-ups that are fixed or recorded. The report route itself is still untested. |
| 33 | USB keyboard-wedge input to POS terminal | open | Not started (unit D1 was planned and not run in this window). `pos.js` has a UI toggle but no keyboard listener. Any implementation must reuse the shared tap input handling rather than add a second parser. |
| 16 | real Lightning integration (CLN/LND) | postponed (product decision) | Activating production Lightning is out of scope. Unit B3 added contract tests with in-process fakes of the four external payment services (40 tests) and an opt-in lane against a real Core Lightning node on regtest (9 scenarios; not part of the gate). The three settlement defects it exposed are fixed on this branch: a payment that settles at the node was recorded `failed` like one never sent (FAULT-FINDING-3, unit C3c), the pay call had no timeout (`42c2759`) and a repeated `pay` of a settled invoice debited the card twice (unit C3f). |
| 15 | cardholder PWA with push notifications | open | Not started. The review of offline caching of financial operations has not been done. |
| 14 | fiat rail display on POS terminal | in progress | The fiat-rail safety defect found by the security lane is fixed (E2-2: no payable request for 0.00 or a non-finite amount). The hard-coded fallback rate is an owner decision (OWNER-8). Whether the POS display meets the issue was not assessed. |
| 3 | SSH 2FA via NTAG424 NFC card | open | Not started. Threat model first; compare with established standards (FIDO2/WebAuthn, TOTP) before any implementation. |

Issues that were not in the historical list and matter for the owner's reading of this one: none were opened by the
campaign. Findings are recorded in `SECURITY-FINDINGS.md`, not as GitHub issues, because they contain security detail.

## Pull requests

| # | Title | Disposition | Note |
|---|---|---|---|
| 113 | bump the dev-minor group (4 updates) | deferred by experiment | Still open on GitHub. Unit E3 merged it on a throwaway branch and ran every tier: all green except `npm run typecheck`, which fails in `playwright.config.ts` because `wrangler@4.166.0` hoists `@types/node@18`. Unit E4 prepares the typing fix on the integration branch; it has to reach `main` before this PR can merge. The browser suite also needs Chromium r1255 installed or cached. |
| 114 | bump valibot 1.5.0 → 1.6.0 | merged upstream | Merged by the owner into `main` (79e372b) on 2026-12-11; the integration branch merged it at d5270cc and it passes the full gate. |
| 115 | bump @noble/hashes 2.4.0 → 2.5.0 | merged upstream | Same merge (79e372b); a runtime dependency, covered by the conformance and vectors tiers. |
| 116 | docs: k1 freshness is lnforward's surface for cashu cards (K2c) | merged upstream | Merged by the owner into `main` on 2026-12-11; a documentation change, contained in the integration branch. |

## Cross-repository

| Repo | # | Title | Disposition | Note |
|---|---|---|---|---|
| Amperstrand/bolty-rs | 101 | boltcard vertical test rig | in progress | The rig it describes lives outside this repository; the card, reader and Worker legs are now reproducible from this checkout (`tools/vpcsc`). The bolty-rs verify leg was not re-run in this campaign. |
