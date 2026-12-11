# DECISIONS — record of engineering decisions

Format: ID · decision · why · status. Decisions that belong to the owner are marked OWNER and are
never taken by the campaign.

## Process and safety

| ID | Decision | Why | Status |
|---|---|---|---|
| D-001 | All campaign work lands on `campaign/*` branches with a non-deploying trunk `campaign/integration`; a draft rollup PR to `main` is do-not-merge and the owner lands it. | A push to `main` auto-deploys to staging and production and publishes evidence. | active |
| D-002 | No deploy, no live smoke, no evidence publishing, no production requests from any campaign job. | Payment and authentication system; owner boundaries. | active |
| D-003 | Playwright is run only against an explicit loopback base URL on ports 8890–8898. | Default base URL is production and the suite performs top-ups and charges. 8787/8788/8899 belong to other projects. | active |
| D-004 | The campaign changes the Playwright default from production to fail-closed: unset base URL refuses to run; non-loopback hosts need an explicit opt-in. | "Default test commands must not be able to hit a live deployment." The owner's evidence pipeline keeps working by setting the base URL and the opt-in explicitly. | adopted — unit A1, integrated 6fd6ba1; the evidence pipeline sets both variables explicitly |
| D-005 | At most two lane workers run concurrently on this host. | ~2.5 GB free memory; the host is shared with the owner's other sessions. | active |
| D-006 | Orchestrator recovery uses a model-free watchdog cron keyed on a process heartbeat. | A lease failure already cost 4 h 21 m of the window. | active |
| D-007 | Synthetic virtual-card UIDs are prefixed by lane (`04B1..` A, `04B2..` B, `04B3..` C, `04B4..` D, `04B5..` E, `04B6..` F, `04C0..` event simulation). | Concurrent workstreams must never share card identities; synthetic cards stay distinguishable from real ones. | active |
| D-008 | Evidence stays local: `/root/handoffs/boltcard-campaign-2026-12/evidence/` (raw) and `docs/engineering-campaign/evidence/` (curated). | Publishing is out of scope; secrets and card identifiers must be redacted. | active |
| D-009 | Posture flags stay default-OFF and protocol compatibility is unchanged. Changing either needs an explicit migration proposal. | Existing documented production posture. | active |
| D-010 | Cryptographic truth is a published vector or an independent implementation, never the implementation under test. A discrepancy is proven against the spec before any code changes. | Anti-self-confirmation principle. | active |

## Toolchain

| ID | Decision | Why | Status |
|---|---|---|---|
| D-011 | pnpm with the frozen lockfile is the package manager; `npm ci` is not applicable. | There is no `package-lock.json`; CI uses pnpm. | active |
| D-012 | Node 22 is the reference runtime. | CI pins Node 22; `CONTRIBUTING.md` ("Node 18+") is stale. | active |
| D-013 | Cloudflare's own local runtime (wrangler dev / Miniflare / vitest-pool-workers) is retained; no homegrown Cloudflare mock replaces it. | Accuracy of the runtime is the point of the simulator. | active |
| D-014 | The `c` gate contract: an odd-length or non-hex `c` answers 400; an even-length `c` that is not 16 hex characters is refused with 403 by the normal validation path on every route. | Both answers are refusals and no 500 remains (units B2 and B2b). A strict 16-hex 400 gate would change three deliberately pinned tests (operator routes keep their 403 contract) with no security benefit. Decided by the orchestrator when unit B2b asked. | active |

## Lane decisions

Lane-level adopt/reject decisions (dependencies, libraries, patterns) are recorded in the pull
request that makes the change and summarised here once integrated.
