# Boltcard Cloudflare Worker

A Cloudflare Worker that turns an NTAG 424 DNA NFC card (a "bolt card") into a payment instrument. A tap
produces a URL with an encrypted, authenticated payload (`?p=…&c=…`); the Worker decrypts it, checks the
AES-CMAC and then does what the card is set up for:

- **Lightning bolt card**: the card answers an LNURL-withdraw request and the Worker settles it through a
  Core Lightning node (REST), an LNBits relay or a Cashu backend.
- **Closed-loop event payments**: operators top a card up, a POS debits it and a refund desk pays the rest
  back. The balance is a number in the card's own Durable Object.
- **Demonstrations on the same card**: identity check, one-time passwords, verifiable credentials and Nostr
  identity pairing.

The service is online for anyone to try, but treat it as a test deployment, not as a payment service.

## The public deployment is a test deployment

The Worker is reachable at <https://boltcardpoc.psbt.me>. It runs with dummy test values:

- the operator PIN is the demo PIN `1234`;
- the card keys in `utils/generatedKeyData.js` are committed to this repository, so they are public;
- the `fakewallet` cards hold a made-up balance, not money.

Do not put real money or real personal data on it. Do not copy its configuration as an example of a
production setup: a real deployment needs its own issuer key, its own operator PIN and a payment backend
you control (see [docs/VENUE-DEPLOYMENT.md](docs/VENUE-DEPLOYMENT.md)).

## Payment methods

| Method | How a payment settles | Real Lightning |
|---|---|---|
| `fakewallet` | Internal accounting in the card's Durable Object | No |
| `clnrest` | Calls a Core Lightning REST API | Yes |
| `proxy` | Relays to an LNBits instance | Yes, upstream |
| `cashu` | Proxies to a [lnforward](https://github.com/Amperstrand/lnforward) Cashu backend | Yes, through the mint |
| `lnurlpay` | LNURL-pay flow for POS cards | Yes |
| `twofactor` | One-time passwords instead of payments | Not applicable |

## Run it locally

You need Node.js 22 and pnpm 11 or newer. No Cloudflare account is needed to run or test the Worker: the
local runtime emulates KV and Durable Objects, and the test tiers talk only to processes on your own machine.

```bash
git clone https://github.com/Amperstrand/boltcard-cloudflareworker.git
cd boltcard-cloudflareworker
pnpm install --frozen-lockfile
PORT=8905 npm run dev
```

`npm run dev` starts a local Worker in the background, prints `WORKER_URL=http://127.0.0.1:8905` once it is
up, and returns. `8905` is only an example: any free loopback port works. Its storage lives under
`.wrangler/dev/` and has nothing to do with the public deployment.

Check that it is up, then open it in a browser:

```bash
curl -s http://127.0.0.1:8905/status
```

| Open | To |
|---|---|
| <http://127.0.0.1:8905/virtual> | Create a virtual NTAG 424 card and simulate taps in the browser. No NFC hardware is needed |
| <http://127.0.0.1:8905/operator/login> | Log in as operator. The PIN is `1234` when `OPERATOR_PIN` is not set |
| <http://127.0.0.1:8905/debug> | The debug console: identify a card, wipe it, try the identity, 2FA and POS pages |
| <http://127.0.0.1:8905/card> | The cardholder page: balance, state and history of a tapped card |

Run your first test, then stop the Worker:

```bash
npm test
npm run dev:stop
```

`npm run dev:status` shows whether the Worker is running, on which port, and what `/status` answers.
`npm run dev:reset` wipes its local storage and starts the Worker again. Give it the port again, because
without `PORT` it picks a free one from `8890-8898`:

```bash
PORT=8905 npm run dev:reset
```

## Test tiers

Each tier answers a different question. Run the lowest one that can fail for your change, and all of them
before you open a pull request.

| Command | What it proves | What it cannot prove |
|---|---|---|
| `npm test` | Unit: handler logic, input validation, page templates, the pages' scripts and security shapes, in a Node process with an in-memory stand-in for the Durable Object | Real SQL, and the routing and middleware around a handler |
| `npm run vectors:check` | Conformance: NTAG 424 SUN against the published NXP vectors | Anything the vectors do not cover; the wider conformance suite is in `tests/conformance` under the unit tier |
| `npm run test:do` | Durable Object: every route of the per-card storage against real SQLite, upgrade in place, concurrent requests to one card | The Worker code that calls it |
| `npm run test:integration` | Integration: the real router and the real Durable Object end to end (lifecycle, withdrawals, CSRF, load), with in-process fakes of the payment backends | A real Core Lightning node, LNBits, Cashu mint or wallet |
| `bash tests/ledger/run-ledger-model.sh` | Money: randomized sequences of operator operations checked against an independent reference ledger (`LEDGER_SEED`, `LEDGER_NUM_RUNS` to vary the run) | A rule that the reference ledger gets wrong too |
| `npx vitest run --config tests/fault/vitest.fault.config.js` | Fault injection: what happens when Durable Objects, KV or a payment backend fails, or a response is lost | Failures no scenario describes |
| `npm run test:e2e:local` | Browser: operator and cardholder journeys through the real pages in Chromium, against a throwaway local Worker that the command starts and stops itself | A physical card, a physical reader, or a browser other than Chromium |
| `npm run test:all` | The unit, Durable Object and integration tiers in that order | Everything above them in this table |
| `npm run typecheck` and `npm run lint` | Strict TypeScript over source and tests; no `innerHTML`, cache-busted script tags, asset hashes and the browser-suite allowlist | Behaviour |

`npm run test:e2e:local` picks a free port from `8890-8898`. Set `DEV_PORTS` to allow it others. It needs
the Chromium build that Playwright expects; if the run reports a missing browser, install it once with
`npx playwright install chromium`. The Playwright suite has no default target: a bare `npx playwright test`
refuses to run. To run it against a Worker you started yourself, name the loopback address:

```bash
PLAYWRIGHT_BASE_URL=http://127.0.0.1:8905 npx playwright test
```

Three checks are opt-in and need hardware or Docker; they are not part of the routine:

- `tests/regtest/run-clnrest-contract.sh`: the Core Lightning adapter against a real node, on regtest only.
- `tools/vpcsc`: a virtual NTAG 424 behind a virtual card reader.
- `TEST_PROVIDER=usb` with a physical reader, and only on a card whose owner asked for it.

What each tier measured at the last recorded run, which routes have no test, and what the whole campaign
could not exercise are in [docs/engineering-campaign/TEST-MATRIX.md](docs/engineering-campaign/TEST-MATRIX.md).
The lowest number of passing tests CI accepts for each tier is the floor in
`scripts/ci/skip-allowlist.json`; this README does not repeat test counts.

## Where the architecture is documented

| Question | Document |
|---|---|
| How is the code organised, and which conventions bind a change? | [AGENTS.md](AGENTS.md) |
| How does a request travel through the Worker, and who owns which state? | [docs/engineering-campaign/ARCHITECTURE.md](docs/engineering-campaign/ARCHITECTURE.md) |
| Which route exists, what guards it, and which tests cover it? | [docs/engineering-campaign/ROUTE-INVENTORY.md](docs/engineering-campaign/ROUTE-INVENTORY.md) |
| How does a card move between states? | [docs/card-lifecycle-design.md](docs/card-lifecycle-design.md) and the lifecycle section of `AGENTS.md` |
| How does the card crypto work? | [docs/boltcard-protocol.md](docs/boltcard-protocol.md) |
| What can go wrong, and what is accepted? | [docs/engineering-campaign/evidence/E/THREAT-MODEL.md](docs/engineering-campaign/evidence/E/THREAT-MODEL.md) and [docs/engineering-campaign/SECURITY-FINDINGS.md](docs/engineering-campaign/SECURITY-FINDINGS.md) |
| Why was it built this way? | [docs/engineering-campaign/DECISIONS.md](docs/engineering-campaign/DECISIONS.md) |

The layout in one glance: `index.ts` builds the router and applies rate limiting and security headers;
`routes/` registers the routes by audience; `handlers/` holds one module per page or API; `card/` holds the
card logic that talks to the Durable Object; `durableObjects/` holds that object and its SQLite handlers;
`templates/` and `static/js/` hold the pages and their scripts; `tests/`, `scripts/` and `tools/` hold the
test tiers and their tooling.

## How a change lands

1. **Branch from `main`.** Commit subjects use a prefix: `feat:`, `fix:`, `refactor:`, `test:`, `chore:`,
   `docs:`. The pre-commit hook regenerates the static asset hashes and runs `npm run lint` and
   `npm run typecheck`; let it run.
2. **Prove it before you open the pull request.** Run `npm run typecheck`, `npm run lint` and the tiers
   your change touches. A fix lands with the test that failed first. A change to money paths also runs the
   ledger model on several seeds and, when the failure mode matters, a fault scenario. A change to an
   operator page adds its browser case to `testMatch` in `playwright.config.ts`.
3. **Open a pull request to `main`.** CI runs two jobs: the unit, Durable Object and integration tiers, and
   the browser tier against its own local Worker. Both check the result files against per-tier floors, so a
   tier that silently runs zero tests fails the job.
4. **Get an independent review** before merging anything on authentication, balances, settlement, lifecycle,
   migrations or deploy configuration.
5. **Merge only a green `main`.** A push to `main` deploys: CI deploys to staging
   (<https://boltcard-staging.psbt.me>), reads back the deployed revision, and then deploys to the public
   deployment through the GitHub environment named `production`.

Several behaviours sit behind flags that are off by default, such as replay rejection, fresh `k1` challenges
and host pinning. `AGENTS.md` documents each one, its default and how to turn it on.

## Read next

- [docs/README.md](docs/README.md) indexes every document under `docs/`.
- [docs/LOCAL-DEVELOPMENT.md](docs/LOCAL-DEVELOPMENT.md): local environments, ports and the browser suite.
- [docs/OPERATOR-GUIDE.md](docs/OPERATOR-GUIDE.md): the top-up, POS and refund workflows on the day.
- [docs/VENUE-DEPLOYMENT.md](docs/VENUE-DEPLOYMENT.md): deploying for an event.
- [CONTRIBUTING.md](CONTRIBUTING.md): the contribution process.
- [CHANGELOG.md](CHANGELOG.md): what changed, by pull request.
