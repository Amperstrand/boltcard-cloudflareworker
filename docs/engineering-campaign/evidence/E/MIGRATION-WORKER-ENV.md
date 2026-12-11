# MIGRATION-WORKER-ENV — making the production guards actually fire

Lane E2 (threat-model), branch `campaign/E2-threat-model`. Companion docs:
`THREAT-MODEL.md`, `SECURITY-REVIEW.md` in this directory.

**Nothing in this document has been deployed or applied.** It is a plan plus
the facts the plan rests on. Every command under "Verification" is for the
owner to run; this lane ran none of them (no credentials, no HTTP to deployed
hosts).

## 1. Current state (verified in the worktree)

`WORKER_ENV` is not set anywhere in `wrangler.toml` — not in top-level `[vars]`,
not in `[env.staging.vars]`. The string `"production"` is therefore never seen by
the code unless it is supplied out of band (dashboard variable or secret).
**Every guard that keys on `WORKER_ENV === "production"` is dormant in a
deployment that is configured only from this repository** (SECURITY-FINDINGS OBS-3).

Deployment topology, from `wrangler.toml` and `.github/workflows/ci.yml`:

| Environment | wrangler config | Worker name | Route | CI deploy command |
|---|---|---|---|---|
| production | top-level (no `[env.…]`) | `boltcard-poc` | `https://boltcardpoc.psbt.me/*` | `npx wrangler deploy` (`ci.yml:99`) |
| staging | `[env.staging]` | `boltcard-poc-staging` | `https://boltcard-staging.psbt.me/*` | `npx wrangler deploy --env staging` (`ci.yml:54`) |

There is no `[env.production]` section. **Production is the top-level config**,
and the top-level config is shared with local `wrangler dev` and with the
vitest DO and integration tiers (`vitest.do.config.js`,
`vitest.integration.config.js` both load `wrangler.toml` through
`configPath`). That sharing is the whole difficulty of the migration: the
naive fix (write `WORKER_ENV = "production"` at top level) would also switch
local dev and two test tiers into production posture.

## 2. What `WORKER_ENV` controls today

| Consumer | Gate | When the gate is off (unset, `development`, `staging`, `test`, …) | When `"production"` |
|---|---|---|---|
| `middleware/operatorAuth.ts:118-125` `getTestOperatorSession` | `env.WORKER_ENV === "production"` | a well-formed `__TEST_OPERATOR_SESSION` object authorizes every operator route and skips CSRF | bypass ignored |
| `middleware/operatorAuth.ts:148-162` `validatePinConfig` | same | missing `OPERATOR_PIN` / `OPERATOR_SESSION_SECRET` accepted (dev fallbacks) | both required; PIN ≥ 4 chars |
| `middleware/operatorAuth.ts:164-170` `checkPin` | same | missing PIN falls back to the demo PIN `1234` | throws without `OPERATOR_PIN` |
| `middleware/operatorAuth.ts:172-180` `createSession` | same | missing secret falls back to the public constant `DEV_SESSION_SECRET` | throws without `OPERATOR_SESSION_SECRET` |
| `getUidConfig.ts:27-30` `getBoltCardK1` | `WORKER_ENV === "production" \|\| ENVIRONMENT === "production"` | public dev K1 pair (`55da174c…`, `0c3b25d9…`) | throws without `BOLT_CARD_K1*` or `ISSUER_KEY` |
| `keygenerator.ts:14-19` `getDeterministicKeys` | `WORKER_ENV === "production"` **only** | public dev issuer key `0000…0001` | throws without `ISSUER_KEY` |

Two consequences worth stating plainly:

- **Fail-open by default.** The guards deny only when explicitly told
  `"production"`. A forgotten variable is indistinguishable from development.
- **Two names, two behaviours.** `getBoltCardK1` honours the legacy name
  `ENVIRONMENT` as well; `getDeterministicKeys`, and all operator gates,
  honour only `WORKER_ENV`. A deploy flagged `ENVIRONMENT=production` alone
  refuses the dev K1 but still derives card keys from the public dev issuer
  key and still accepts the demo PIN. Pinned by
  `tests/security/workerEnvGuards.test.ts` ("characterizes ENVIRONMENT=production
  mismatch…").

Not gated by `WORKER_ENV` at all (cross-reference, outside this lane's
ownership): `utils/otp.ts` falls back to the public dev issuer key with a
warning only; `rateLimiter.ts` fails open whenever the `RATE_LIMITS` binding is
absent — and `wrangler.toml:10-12` deliberately ships without it.

## 3. What breaks when `WORKER_ENV = "production"` takes effect

1. **Operator login** answers `500 {"reason":"Operator PIN not configured"}` until
   `OPERATOR_PIN` (≥ 4 characters) and `OPERATOR_SESSION_SECRET` exist as
   secrets. `checkPin` / `createSession` throw otherwise.
2. **The `__TEST_OPERATOR_SESSION` bypass and its CSRF skip stop working.**
   Anything that relied on them needs a real login (the Playwright
   `globalSetup` in `tests/e2e/auth.setup.ts` already does a real login).
3. **Every card tap, key fetch, VC issue and 2FA derivation returns `500`** until
   `ISSUER_KEY` is set (`keygenerator.ts:15-17`), and PICC decryption needs
   `BOLT_CARD_K1` / `BOLT_CARD_K1_0`+`_1` or `ISSUER_KEY` (`getUidConfig.ts:27-30`).
4. **Unit tests are unaffected**: they build `env` objects directly. Those that
   pass `WORKER_ENV: "test"` keep the bypass.
5. **DO and integration tiers are unaffected by the recommended option below**
   because the top-level config stays in development posture. They *would* be
   affected by the rejected variant (top-level `WORKER_ENV = "production"`): the
   bypass is ignored under workerd and `ISSUER_KEY` becomes mandatory. Not
   executed here; the tier configs are outside this lane's ownership.
6. **Bench / HIL lanes** use staging or local and must keep the development
   posture (ops#26: "staging posture is session-scoped and never asserted").
7. **Posture watch** (`scripts/live-flag-verify.mjs --expect default-off`) is
   unaffected: it asserts k1===c, replay 200, port 8443 and `/status`.

## 4. Recommended migration

### Step 0 — inventory (owner, read-only, no deploy)

```sh
npx wrangler secret list                 # production Worker (top-level = boltcard-poc)
npx wrangler secret list --env staging
```

Expected on **production**: `OPERATOR_PIN`, `OPERATOR_SESSION_SECRET`, `ISSUER_KEY`
(and `BOLT_CARD_K1` or `BOLT_CARD_K1_0`/`_1` if keys are not derived from
`ISSUER_KEY`). No entry named `__TEST_OPERATOR_SESSION`. On **staging**: the
development posture is expected; nothing to change.

If `OPERATOR_SESSION_SECRET` is absent on production today, operator session
cookies are HMAC-signed with a constant that is public in this repository
(`middleware/operatorAuth.ts` `DEV_SESSION_SECRET`) and can be forged by anyone.
That is the most urgent item in this document and it is not fixed by a code
change — only by setting the secret.

### Step 1 — flag production, leave everything else alone (recommended)

Set the flag as a **secret on the existing production Worker**, not as a
`[vars]` entry and not as a dashboard *variable*:

```sh
printf 'production' | npx wrangler secret put WORKER_ENV
```

Why a secret and not a variable: `wrangler deploy` reconciles dashboard
*variables* with `wrangler.toml` and removes the ones the file does not declare,
so a dashboard variable would be erased by the next CI deploy. Secrets are left
untouched by deploys.

Result: production fails closed; local `wrangler dev` (local mode) and both
workerd test tiers keep reading the top-level config, which stays unflagged.
`wrangler dev --remote` *does* use deployed secrets and would run in production
posture — expected, and the reason to test locally in local mode.

Staging: optionally add `WORKER_ENV = "staging"` to `[env.staging.vars]` as a
label. Do **not** set it to `"production"` there; the bench lanes depend on the
open posture by decision (ops#26).

### Step 1, alternative — explicit `[env.production]` block (not recommended first)

Config-as-code: a `[env.production]` section carrying `name = "boltcard-poc"`,
`routes`, `kv_namespaces`, `durable_objects.bindings`, the three `[[migrations]]`
blocks, `vars` and `observability`, with `WORKER_ENV = "production"`, and CI
deploying with `--env production`. Wrangler does not inherit `vars`, bindings or
routes into environments, so all of it must be duplicated — the
`[env.staging]` block in this file is the precedent. It keeps the same Worker
name so Durable Object storage and secrets carry over.

**Unverified:** whether Wrangler accepts an environment block whose `name`
equals the top-level worker name without warnings or a rename. Validate with
`npx wrangler deploy --dry-run --env production --outdir /tmp/opencode/wrangler-dry`
before relying on it. This lane did not run it.

### Step 2 — one predicate, one name (code change, needs its own unit)

Replace the six scattered comparisons with a single helper
(`isProductionEnv(env)`, `WORKER_ENV` only) and delete the `ENVIRONMENT` branch
in `getUidConfig.ts:27`, or keep the legacy name as an alias *everywhere*. The
current split is a trap for anyone setting `ENVIRONMENT` believing it flags
production. `keygenerator.ts` and `getUidConfig.ts` are outside this lane's
ownership; the regression test for the change already exists
(`tests/security/workerEnvGuards.test.ts`, `tests/getUidConfig.test.ts`,
`tests/keygenerator.test.ts`).

### Step 3 — owner decision, not attempted here

Default-deny (unknown or unset `WORKER_ENV` treated as production unless it is
explicitly `development` / `test`). It is the only shape that is safe against a
forgotten variable, but it flips the default for every local and test context
and needs the tier configs updated first. Recorded as a follow-up.

## 5. Rollback

Step 1: `npx wrangler secret delete WORKER_ENV` — restores today's behaviour
immediately, no code change. Nothing in this lane's code depends on the flag
being set; the fixes hold with or without it.

## 6. Verification (owner-run)

| Check | Command | Passes when |
|---|---|---|
| production secrets present | `npx wrangler secret list` | `OPERATOR_PIN`, `OPERATOR_SESSION_SECRET`, `ISSUER_KEY` listed; no `__TEST_OPERATOR_SESSION` |
| bypass inert on production | `curl -s -o /dev/null -w '%{http_code}\n' https://boltcardpoc.psbt.me/api/keys` | `302` (redirect to login). `200` means the operator surface is open — treat as critical |
| session not forgeable with the public dev secret | sign a `{shiftId,iat,exp}` payload with `DEV_SESSION_SECRET` as in `middleware/operatorAuth.ts`, send it as `op_session` to `/api/keys` | `302`. `200` means `OPERATOR_SESSION_SECRET` is unset |
| login still works | open `/operator/login`, enter the real PIN | lands on `/operator/pos` |
| dev K1 refused | `npx wrangler tail --format json` during a tap, or rely on absence of the warning `Using fallback BOLT_CARD_K1 development keys` | warning never appears on production |
| posture unchanged | `node scripts/live-flag-verify.mjs https://boltcardpoc.psbt.me --expect default-off` | exits 0 |

The flag itself is not observable over HTTP, which is why the first row is a
`wrangler` command and not a probe.

## 7. Not verified by this lane

- Whether `OPERATOR_PIN`, `OPERATOR_SESSION_SECRET`, `ISSUER_KEY` or
  `__TEST_OPERATOR_SESSION` are set on the deployed production or staging
  Workers. No credentials were used and no requests were sent to deployed hosts.
- Whether `ENVIRONMENT` is set anywhere out of band.
- Whether any Playwright spec or bench lane depends on `__TEST_OPERATOR_SESSION`
  on a deployed host. In this repository only unit tests set it; the E2E
  provider logs in for real.
- Wrangler's handling of an environment block named identically to the
  top-level worker (alternative in Step 1).
