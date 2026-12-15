# Local development

How to run the Worker on your machine and how to point the Playwright suite at it.
Deployment is out of scope here; see `AGENTS.md` for the architecture and
`CONTRIBUTING.md` for the contribution flow.

Everything on this page binds to loopback only and needs no Cloudflare credentials.

## Quick start

```bash
pnpm install --frozen-lockfile
npm run dev              # starts the Worker and prints WORKER_URL=http://127.0.0.1:<port>
npm run test:e2e:local   # full Playwright suite against a throwaway local Worker
npm run dev:stop
```

## The local Worker

`npm run dev` starts `wrangler dev` **non-interactively and detached**, waits until
`GET /status` answers `200` (at most 60 s), prints one machine-readable line
followed by the status JSON, and exits while the Worker keeps running:

```
WORKER_URL=http://127.0.0.1:8890
{
  "status": "OK",
  "message": "Server is running",
  ...
}
```

Without an issuer key the Worker uses the public deterministic development issuer
key (synthetic, safe to commit). The operator demo PIN is `1234`.

| Command | What it does |
|---|---|
| `npm run dev` | Start an environment. Refuses if it is already running. |
| `npm run dev:status` | pid, port, uptime, storage location and the live `/status` JSON. Exit code 0 only when the Worker is up **and** answers. |
| `npm run dev:stop` | Stop the environment. Signals only the process tree it started; never anything else. |
| `npm run dev:reset` | Stop, delete the environment's storage, start again. |
| `npm run dev:logs [N]` | Last `N` lines of the wrangler log (default 50). |

### Variables

| Variable | Meaning | Default |
|---|---|---|
| `PORT` | Port to use. When set, it is honoured exactly: a busy or invalid port is an error and the tool **never falls back to another one**. | First free port of `8890-8898`. |
| `DEV_PORTS` | Comma/space separated ports and `lo-hi` ranges this checkout may use. Narrows the automatic choice and acts as an allowlist for `PORT`. | Unset: `8890-8898`, `PORT` unrestricted. |
| `DEV_ENV` | Name of the environment. Each has its own port, storage, state file and log, so several can run at once. Letters, digits, `-`, `_`. | `default` |
| `DEV_PERSIST` | `persistent` keeps the Worker's KV/DO storage across restarts; `ephemeral` uses a temp directory that is deleted on stop. | `persistent` |

### Two environments at once

```bash
npm run dev                                  # auto-selects a free port, e.g. 8890
DEV_ENV=b PORT=8897 npm run dev              # a second, independent Worker
DEV_ENV=b npm run dev:status
DEV_ENV=b npm run dev:stop
npm run dev:stop
```

On a shared machine, tell the tool which ports are yours so that automatic
selection cannot wander: `DEV_PORTS=8890,8897 npm run dev`.

### Where things live

Everything is under `.wrangler/dev/<DEV_ENV>/` (gitignored): `state.json` (pid,
port, storage location), `wrangler.log` and `persist/` (persistent storage).
Ephemeral storage lives in a `boltcard-dev-*` directory under the system temp dir
and is removed by `dev:stop`.

### What the tool will not do

- Start a second Worker for an environment that is already running.
- Bind to anything but loopback.
- Kill a process it did not start. Before signalling, `dev:stop` checks that the
  recorded pid is still the wrangler process it started for that environment; a
  pid that was recycled by another process is left alone.
- Leave a failed start behind. If the Worker does not become healthy, it is stopped
  again, the last 40 log lines are printed and the exit code is non-zero.
- Hand out a link to another address than its own. See the next section.

### The Worker's own address

`npm run dev` passes `--host 127.0.0.1:<port>` to `wrangler dev` (`wranglerDevArgs` in
`scripts/dev/lib.mjs`, the same arguments `npm run test:e2e:local` uses). That is the host the Worker
sees in `request.url`, so a page served from `http://127.0.0.1:8890` hands out links that name
`http://127.0.0.1:8890`: the programming link and QR code on `/experimental/activate`, the address the
`/login` and `/debug` scripts call, the `callback` of a withdrawal response.

Without `--host`, `wrangler dev` infers the host from the first route in `wrangler.toml`, which is the
production route, and every local page names the production deployment (issue #157). A developer who
followed such a link pointed the programmer app at production for keys. Start `wrangler dev` by hand
with `--host 127.0.0.1:<port>`, or you get the production host back.

When the Playwright suite runs against a loopback Worker, its browser can reach no other host: no
name but the Worker's own and `localhost` resolves (`loopbackOnlyUseOptions()` in
`scripts/dev/playwright-target.mjs`, passed as `use.launchOptions` in `playwright.config.ts`), so a
page that names another host fails in the test instead of sending the suite's card taps and operator
actions there, and the browser ignores any proxy configured on the machine (through a proxy the
name would be handed to the proxy, and the rule would not be consulted).
`tests/e2e/loopback-only.spec.ts` reads the rule back through the browser on every loopback run. A target on `localhost` names the Worker `localhost`; the Worker itself always listens
on `127.0.0.1`, so the suite does not start one for an IPv6 target.

## Playwright

The end-to-end suite performs **financial operations** (top-ups, charges, refunds,
voids) against whatever Worker it is pointed at. It therefore has **no default
target**: it refuses to run — before a single test — until a target is named.

| `PLAYWRIGHT_BASE_URL` | Result |
|---|---|
| unset or empty | Refused, with instructions. |
| Malformed, not `http`/`https`, or with credentials, a path, a query or a fragment | Refused. |
| Loopback (`127.0.0.0/8`, `[::1]`, exact `localhost`) | Allowed. (`*.localhost` subdomains are resolver-dependent and treated as remote.) |
| Any other host | Refused unless `PLAYWRIGHT_ALLOW_REMOTE=1` is set as well. |

| Variable | Meaning |
|---|---|
| `PLAYWRIGHT_BASE_URL` | Where the suite runs. Required. |
| `PLAYWRIGHT_PORT` | Port of the local server when the base URL has none. May not disagree with a port in the URL. |
| `PLAYWRIGHT_ALLOW_REMOTE` | Must be exactly `1` to run against a non-loopback host. |
| `PLAYWRIGHT_WEB_SERVER` | `auto` (default) or `none`. `none` means the server is managed elsewhere and Playwright must neither start nor adopt one. |
| `PLAYWRIGHT_RESULTS_DIR` | Optional. Relocates report and artifacts inside the repository. Used by `npm run test:e2e:local`. |

### Three ways to run it

**1. One command, nothing to remember (recommended)**

```bash
npm run test:e2e:local
npm run test:e2e:local -- tests/e2e/operator-ui.spec.ts
```

Starts an isolated Worker with throwaway storage (`DEV_ENV=e2e-local`), runs the
whole suite against it, writes `test-results/e2e-local/report.json` plus artifacts
and HTML report, and **always** stops the Worker again — on success, on failure and
on Ctrl-C. Exits with the Playwright exit code. It never reuses a server it did not
start.

**2. Against a Worker you manage**

```bash
npm run dev                                   # note WORKER_URL=...
PLAYWRIGHT_BASE_URL=http://127.0.0.1:8890 PLAYWRIGHT_WEB_SERVER=none npx playwright test
```

Use this while developing: the Worker and its storage survive between runs.

**3. Let Playwright manage the server**

```bash
PLAYWRIGHT_BASE_URL=http://127.0.0.1:8890 npx playwright test
```

With nothing listening on the port, Playwright starts a Worker itself (on the
port taken from the URL, or `PLAYWRIGHT_PORT`) and stops it at the end. If
something already listens, it is **reused, whatever it is** — prefer way 1 or 2
when it matters which server that is.

Reports go to `test-results/` (`report.json`, `html-report/`, `artifacts/`).

## Troubleshooting

| Message | Cause and fix |
|---|---|
| `PLAYWRIGHT_BASE_URL is not set` | The suite has no default target. Run `npm run test:e2e:local`, or `npm run dev` and pass the printed URL. |
| `DEV_ENV "default" is already running` | Use it as is, stop it with `npm run dev:stop`, or start another environment with `DEV_ENV=<name>`. |
| `PORT=<n> is already in use` | Something listens there. Pick another `PORT` or unset it to auto-select. |
| `PORT=<n> is not in DEV_PORTS` | The port is outside the ports allowed for this checkout. |
| `did not come up ...` followed by log lines | The Worker failed its health check. Full log: `npm run dev:logs`. |
| `ERR_CONNECTION_REFUSED` from Playwright | Nothing listens on the target and no server is started for it (`PLAYWRIGHT_WEB_SERVER=none`, or an unknown port). Start one or use way 3. |
