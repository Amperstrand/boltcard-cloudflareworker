# The proxy and the legacy cards

Date: 2026-12-12
Unit: E5w (window 2, lane E). Research only: nothing was removed, no adapter was changed, nothing was deployed.
Corrected 2026-12-15 (issue 177): one line of the sources list at the end named the wrong parent of the programmer app's repository; GitHub's answer replaces it.

This note answers the question raised on issue #52 ("understand what it is and why") in six parts, then lists what stays unknown. It is written for a reader who has not read the code.

How to read the citations. `path:line` is a file in this repository and the line range that was read. Short hashes are commits in this repository. Other repositories and issues are named; the links are in the last section. Key values are not repeated here: where a key matters, the note names the file and line that holds it.

## 0. Three different things are called "the proxy"

| Name | What it is | State on 2026-12-12 |
|---|---|---|
| The `proxy` payment method | Code inside this Worker. It hands a card tap to another server and returns that server's answer to the wallet. | Present and tested. No card is known to use it. |
| The host `proxy.psbt.me` | A separate server that used to answer cards. It held a card database. | Dead since about 2026-08-24. Its database is gone. Its name still exists in DNS. |
| The repository `Amperstrand/boltcard-proxy` | Two static web pages: a "Boltcard UID Decryptor" tool. | Alive as a GitHub Pages site. It shares only the name with the two above. |

## 1. What the proxy was

### 1.1 The `proxy` payment method in this Worker

A card holds no money. It holds keys and an address. When someone taps it, the wallet asks that address for a payment request. This Worker answers for its own cards. For a card set to `proxy` it does not: it passes the tap to the address stored in the card's configuration and relays the answer.

`proxy` is one of six payment methods (`utils/constants.ts:73-80`). Its only setting is one address, `proxy.baseurl`, stored with the card (`types/core.ts:11`, `durableObjects/cardReplay/schema.ts:47-53`).

**What a tap does**

1. The Worker identifies the card from the tap (`handlers/lnurlwHandler.ts:269-282`).
2. It checks the tap's signature (the CMAC) when the card's configuration holds the key for that, K2, and refuses the tap with 403 when the check fails (`handlers/lnurlwHandler.ts:164-172`, `185-188`). When the configuration has no K2 and the card is on a relay, it skips the check and leaves it to the other server (`handlers/lnurlwHandler.ts:173-175`).
3. It records the tap and relays it (`handlers/lnurlwHandler.ts:155`, `194-201`).
4. The relay itself (`handlers/proxyHandler.ts:30-97`):
   - the target must be a valid `https:` address; anything else is refused with 400 before any network call (`:31-40`);
   - the two values the card produced, `p` and `c`, are appended (`:41-42`);
   - only four request headers are passed on (`:5-10`, `:66`); three are added so the other server knows what was checked: `X-BoltCard-UID`, `X-BoltCard-CMAC-Validated`, `X-BoltCard-CMAC-Deferred` (`:67-69`);
   - redirects are not followed (`:75`);
   - the other server's status and body reach the wallet as they came; only four response headers are passed on (`:12-17`, `:88-91`);
   - a failed network call becomes `500 Internal error` (`:93-96`).
5. The call has no timeout (`handlers/proxyHandler.ts:79`). That is recorded as open finding C3FR-7 (`docs/engineering-campaign/SECURITY-FINDINGS.md:50`).

So the other server receives `GET <baseurl>?p=<p>&c=<c>` and must return a LNURL-withdraw answer. The wallet then calls that server back, not this Worker. The tests pin exactly this shape and the verbatim pass-through (`tests/adapters/proxy.contract.test.ts:45`, `140-205`).

**What it was for**

`docs/lnbits-integration.md` calls it "Mode 2: LNBits Passthrough": "LNBits owns the card and generates random keys. Our worker relays the card tap." (`:47`). LNBits decrypts, checks, limits and pays (`:54-58`); "Our worker doesn't know them" (the keys, `:60`). The stated price: "No local counter tracking. No local rate limiting. Fully dependent on LNBits availability." (`:73`). The payment-method table agrees: balance source "Upstream", ledger "No" (`AGENTS.md:25`). The same page describes two variants: this Worker's deterministic keys registered at LNBits ("Mode 3", `:79-110`) and this Worker holding only K1 ("Mode 4", `:114-146`).

In practice it was built for one card. The first commit, `8e6b2ca` (2025-03-01), is titled "added a hardcoded proxy to lnbits for a specific card". Two days later the address became part of the card's configuration (`a5d3237`) and the relay was selected by `payment_method` (`918cbd5`). Later commits made the CMAC check optional (`7be09a3`, 2026-04-15) and added the header allow-lists (`8e5852d`, 2026-04-26). The saved configuration of that card shows where the relay went: a public LNBits demo instance. By then the card's payment method was `clnrest` and the relay address was left in its configuration (`keys/backups/static-uid-config-backup.csv:2`). No saved configuration in the repository sets `payment_method` to `proxy` (the other four rows of that file are clnrest, fakewallet and lnurlpay).

**What else depends on the relay code**

The Cashu payment method calls the same relay function with its own address (`handlers/lnurlwHandler.ts:203-210`, `AGENTS.md:288`). Removing the relay would break Cashu cards.

**Tests that cover it**: `tests/proxyHandler.test.ts` (12), `tests/adapters/proxy.contract.test.ts` (8), fault scenario F-EXT-07 (`tests/fault/external-faults.fault.ts:277`), Cashu routing (`tests/integration/cashuRouting.test.ts`).

### 1.2 The host proxy.psbt.me

This was never part of this Worker.

- It was a separate service: the Go bolt card service with a PostgreSQL database, a Lightning node and a Cloudflare tunnel (issue #52; the runbook of the bolty-rs repository, `AGENTS.md:145` there).
- Cards carried the address `lnurlw://proxy.psbt.me/ln?p=…&c=…` (`docs/troublesome-cards.md:11`). `/ln` is the withdraw route of the Go reference server (`boltcard/boltcard`, `main.go:44`).
- It stopped answering around 2026-08-24. Issue #52 records that the virtual machine it ran on was deleted, so its card database is gone.
- This Worker does not serve that name. Its only route is `https://boltcardpoc.psbt.me/*` (`wrangler.toml:14-16`) and it has no `/ln` path (`routes/public.ts:33-91`).
- On 2026-12-12 the name still resolves in DNS and is served through Cloudflare (a DNS lookup only; no request was sent to the host). A tap on such a card still reaches Cloudflare, which answers with an error page instead of a payment request.

### 1.3 The upstream design, from its public documentation

Both open-source projects behind the name share one design: the card is a credential, and a server stands behind it that receives the tap, applies the payment rules and pays. A "proxy" in this line is a relay put in front of such a server.

- The Go reference server, which issue #52 calls the "Go boltcard proxy fork": "Each bolt card makes use of a service to receive the request from the merchant system, apply payment rules and make payment." (`docs/SYSTEM.md` in `boltcard/boltcard`). Its README now says the software is no longer maintained and names Bolt Card Hub – Phoenix Edition instead.
- The LNBits extension that this Worker's `proxy` relays to: "This extension allows you to link your Bolt Card on a NXP NTAG424 DNA tag with a LNbits hub that generated new links on each tab" (README line 5 in `lnbits/boltcards`). Its scan endpoint, `GET /api/v1/scan/{external_id}` with `p` and `c` (`views_lnurl.py:31-53` there, commit `49b5bab`), is the exact shape this Worker sends. This is the upstream source that the campaign evidence left open ("no upstream document was pinned", `docs/engineering-campaign/evidence/B/ADAPTER-CONTRACTS.md:90`).

### 1.4 The repository Amperstrand/boltcard-proxy

A public repository with two pages and no README. `index.html` forwards to `recover.html`, a static "Boltcard UID Decryptor": paste a card's `lnurlw` address (or read it by NFC), enter K1, and it decrypts the card's UID from `p`. It is deployed as a GitHub Pages site with no custom domain (first deployed 2024-12-04). It is a diagnostic tool, not a payment service. It is not recorded what it was written for. Its sample address has the shape of a LNBits scan URL on the `proxy.psbt.me` host.

## 2. Why cards point at it

**The address is written into the card when the card is programmed, by whoever programs it.** The programming service returns the keys together with the address, and the phone app writes both to the chip: `docs/lnbits-integration.md:193` ("Returns keys + lnurlw_base for the NFC programmer app to write to the card"); upstream does the same (LNBits `views_lnurl.py:117`, `145`). For cards programmed through this Worker the address is `lnurlw://boltcardpoc.psbt.me/` (`utils/responses.ts:38-60`, fields `LNURLW_BASE` and `LNURLW`). A card programmed by the old service points at `proxy.psbt.me` and keeps doing so until someone holds it against a phone and rewrites it. Nothing on the server side can change it.

That is the whole answer. The card was issued by that service; the one card that was examined was programmed in December 2024 (`docs/troublesome-cards.md:31-33`). The address outlived the service.

**What such a card does today.** Tapped, it sends the wallet to `proxy.psbt.me`, which no longer answers with a payment request. The tap never reaches this Worker. The card does not pay, and it cannot be made to pay without either bringing that name back to life or rewriting the card.

**Why this Worker would refuse the tap if the name were pointed here**

1. There is no `/ln` path (see 1.2).
2. The Worker cannot read the card. It decrypts `p` only with the keys configured for the deployment (`getUidConfig.ts:10-37`, `boltCardHelper.ts:29-41`). A card keyed by the old family is refused with "Unable to decode UID from provided p parameter." (`boltCardHelper.ts:62-64`).
3. The retry that reads such cards is switched off. `ENABLE_PERCARD_FALLBACK` was removed from the deployment on 2026-08-26, after an inventory found no per-card-keyed card active (`docs/percard-fallback.md:65-76`; the variable is absent from `wrangler.toml:18-23`). The code is still there, behind the flag (`boltCardHelper.ts:43-60`).

**The flow that moves a card to this Worker**

1. Identify the card and the key it holds: tap it on `/login`, or post its `p` and `c` to `/api/identify-issuer-key`. Both try every issuer key the Worker bundles, the old family included (`utils/cardMatching.ts:43-170`, `handlers/identifyIssuerKeyHandler.ts:8-32`). The answer names the key's label, the key version and whether the card is in the per-card list.
2. Get the card's present keys. `/login` returns all five (`handlers/loginHandler.ts:74-96`). `GET /api/keys?uid=<uid>` lists every key set that can be derived for the card (`handlers/getKeysHandler.ts:126-171`).
3. Wipe the card. The login page offers a reset link for the phone app (`handlers/loginActions.ts:101`). The app authenticates with K0 and writes zeros (`ResetBoltcard.tsx:106-158` in the programmer app).
4. Program the card for this Worker: `boltcard://program?url=…?onExisting=UpdateVersion` (`handlers/activatePageHandler.ts:12-15`, `handlers/fetchBoltCardKeys.ts:81-172`). The card now points at `boltcardpoc.psbt.me`; its first tap moves it to `active`; it pays by the payment method the Worker set for it.
5. Check the card's configuration. A card whose row says `payment_method: "proxy"` with an address is relayed, not paid (`handlers/lnurlwHandler.ts:155`). None of the steps above changes that field.

Steps 3 and 4 rewrite the chip, so the card itself must be there. No server can do this remotely.

## 3. Which cards may depend on it

**What the repository records**

| Card | Why it is in this note | Evidence | State |
|---|---|---|---|
| `04C474FA967380` | Carried `lnurlw://proxy.psbt.me/ln?p=…&c=…` | `docs/troublesome-cards.md:5-33` | Wiped to factory defaults on 2026-08-25 (`:12`); all five keys were proven correct on the card first (`:24-26`) |
| `044561FA967380` | The one card this Worker's `proxy` relay was built for | commit `8e6b2ca`; `keys/backups/static-uid-config-backup.csv:2` | Not recorded |
| The 104 cards in `keys/_percard_k.psbt.me.csv` | Share one K1 with the first card; the file is labelled "Per-card keys from k.psbt.me (LNBits export)" (`:1`) | `docs/troublesome-cards.md:19`, `:87-89` | Not recorded; no card name is filled in |
| `043365FA967380` | Same chip batch as the 104; half wiped; none of the five known keys fits | `docs/troublesome-cards.md:35-138` | Unrecovered; its key is unknown (`:105-108`) |

**What this unit checked and found**

1. *The 104 "per-card" rows are not random keys.* All 104 are derivations of one bundled issuer key, labelled `boltpoc-3` (`keys/boltcardpoc.psbt.me.csv:7`), at key version 1.
   - Method: the derivation function this Worker uses (`deriveKeysFromHex` from `@ntag424/crypto`, wrapped at `keygenerator.ts:27-29`) was run on every row, for each of the five bundled issuer keys and versions 0 to 3. The run printed counts only; it is kept as `derive-check.mjs` and its log in the campaign's `evidence/E5/` directory.
   - Result: only `boltpoc-3` at version 1 reproduces the rows. k0: 104 of 104. k1: 104 of 104. k2: 104 of 104. At versions 0, 2 and 3 only k1 matches. No other bundled key matches any row. The rows have 104 distinct UIDs and exactly one distinct K1.
   - For the first card above, the K3 and K4 that were proven on the card before the wipe (`docs/troublesome-cards.md:21-22`) are the same derivation. The card is line 95 of the per-card file, as that document says.
   - What it means: the keys of these 104 cards do not depend on any lost database. They follow from a key that is in this repository. The same should hold for any other card the old service keyed the same way; no other such card has been examined.
2. *The repository is public* (GitHub API, 2026-12-12). The per-card file, the issuer keys and the derivation are readable by anyone. That is the existing design ("percard keys are already git-tracked", `docs/percard-fallback.md:59`) and it is what makes recovery possible. It also means that if any of these cards still pays anywhere, its K0 is public.
3. *A small drift in the documentation.* `docs/percard-fallback.md:58` estimates about ten distinct per-card K1s for this file. The count is one.

**What the repository cannot know**

- How many cards the old service issued, and how many are in circulation.
- Whether any card other than the first carries the `proxy.psbt.me` address. The 104 rows say nothing about addresses.
- Whether `k.psbt.me`, the LNBits instance the 104 rows came from, still exists. Its name resolves in DNS; no request was sent to it.
- Which payment method any card has today. The Durable Object storage was reset on 2026-08-26 (`wrangler.toml:32-42`), which removed every configuration row older than that. The card index keeps each indexed card's payment method (`utils/cardIndex.ts:13`, `43`), but the audit page does not show it (`handlers/cardAuditHandler.ts` has no payment-method field).
- Whether the card database of `proxy.psbt.me` is really unrecoverable. The repository only has the statement in issue #52.

**Where that knowledge would live now**: the owner's Cloudflare dashboard (DNS, tunnels, request analytics for both names); the owner's card index in KV; any backup of the deleted machine or of the `k.psbt.me` LNBits database (`docs/KEY-RECOVERY.md:363-395` names the file and the table); and the 2024 server log cited at `docs/troublesome-cards.md:18`, `:21`, which is not in this repository and was not found on this machine.

## 4. What "recover" and "wipe" need

**What each key does on the card.** Five AES keys live in the chip (`docs/boltcard-protocol.md:37`).

| Key | Used for | What it means for recovery |
|---|---|---|
| K1 | Encrypts the UID and the counter into `p` (`docs/boltcard-protocol.md:130-150`). Upstream calls it the "meta key, key #01". | Needed to learn which card a tap came from. Not needed to change the card. |
| K2 | Computes the CMAC, `c`. Upstream calls it the "file key, key #02". | Needed to check a tap. Not needed to change the card. |
| K0 | Authenticates to the card. Upstream calls it the "auth key". The card's file settings can be changed only with it (`docs/troublesome-cards.md:46-49`). | Needed for every change, the wipe included. |
| K3, K4 | Not used in payments. | Needed as the "current values" to wipe those two slots. The phone app changes slots 1 to 4 one at a time and reports each (`ResetBoltcard.tsx:108-148`): a wrong value makes that one step report FAILED and leaves the slot keyed; the other steps still run. |

For a deterministic card, the five keys follow from one issuer key, the UID and the key version (`docs/KEY-RECOVERY.md:61-70`, `keygenerator.ts:10-29`). Every card this Worker issues is deterministic, and so are the 104 rows. To recover such a card you need the issuer key; the UID and the version come from a tap (step 1 in section 2).

For a card with random keys, which is how LNBits issues them, the three values K0, K1 and K2 must be recorded somewhere. Upstream sets K3 equal to K1 and K4 equal to K2 on such cards and warns: "Always backup all keys that you're trying to write on the card. Without them you may not be able to change them in the future!" (README lines 21 and 70 in `lnbits/boltcards`).

**What this Worker keeps**

| Where | Holds | Does not hold |
|---|---|---|
| `keys/*.csv`, bundled into the Worker by `scripts/build_keys.js` | 4 issuer keys; per-card K0, K1, K2 for 104 cards | K3 and K4 of the per-card rows |
| A card's Durable Object row (`durableObjects/cardReplay/schema.ts:30-42`, `:47-53`) | K2, the payment method, the extra configuration (a `proxy.baseurl` would be here), the label and fingerprint of the issuer key | The issuer key itself; K0, K1, K3, K4 |
| The deployment's secrets (`ISSUER_KEY`, `BOLT_CARD_K1`, `RECOVERY_ISSUER_KEYS`; `getUidConfig.ts:10-25`, `utils/keyLookup.ts:38-57`) | The keys in use now | Not readable from the repository |

**The paths, and what each one needs**

| Path | Needs | Returns | Who may call it |
|---|---|---|---|
| `POST /login` with the card's `p` and `c` | A tap | All five keys, the version, the key label, links to wipe and to program (`handlers/loginHandler.ts:60-119`) | Anyone (see note 1 below) |
| `POST /api/identify-issuer-key` | `p`, `c` | UID, version, key label, fingerprint (`handlers/identifyIssuerKeyHandler.ts:8-32`) | Operator session |
| `GET /api/keys?uid=` | UID | Every key set that can be derived (`handlers/getKeysHandler.ts:126-171`) | Operator session |
| `POST /api/keys`, `GET /api/keys?format=boltcard` | UID | One key set (`handlers/getKeysHandler.ts:25-34`); see note 3 | Operator session |
| `GET /api/bulk-wipe-keys?uid=&key=&version=` | UID, any issuer key, version | All five keys and a reset link (`handlers/bulkWipeHandler.ts:9-55`) | Operator session; the `/experimental/bulkwipe` page lists the bundled keys to pick from (`handlers/bulkWipePageHandler.ts:22-39`) |
| `GET /experimental/wipe?uid=` | UID of a card this Worker keyed | Wipe keys derived from the deployment's own issuer key (`handlers/resetHandler.ts:11-45`) | Operator session |
| `/api/v1/pull-payments/<id>/boltcards?onExisting=KeepVersion` | The card's `lnurlw` address, read by the phone app | Wipe keys, after checking the tap (`handlers/fetchBoltCardKeys.ts:174-225`) | Open unless `KEY_ENDPOINTS_AUTH=operator` (`routes/api.ts:18`, `docs/engineering-campaign/SECURITY-FINDINGS.md:73`) |

The guards are at `routes/api.ts:12-20`, `routes/admin.ts:21-30` and `routes/public.ts:37-38`.

**Four things in these paths that matter for the old cards**

1. `POST /login` with `p` and `c` now requires a valid CMAC before returning any UID, state or keys, failing closed with `403` when no candidate verifies the tap (`handlers/loginHandler.ts:66-71`; PR #139, closing OWNER-12 on the standing instruction to fix defects, confirmation requested on issue #133). Previously a decryptable `p` with an unverified `c` returned all five keys (`docs/engineering-campaign/SECURITY-FINDINGS.md:79`). An old card whose CMAC still validates under a bundled issuer or per-card key continues to be recovered on `/login` without an operator, while a card whose CMAC cannot be validated no longer shows keys there (`docs/KEY-RECOVERY.md`).
2. `POST /api/identify-card` cannot read an old-family card. It decrypts only with the deployment's configured keys (`handlers/identifyCardHandler.ts:35-38`). Use `/api/identify-issuer-key` or `/login`.
3. For a UID in the per-card file, `POST /api/keys` answers with the per-card key set first (`handlers/getKeysHandler.ts:26-34`), and that set carries K3 = K1 and K4 = K2. That is right for a card LNBits issued and wrong for the 104 rows, whose real K3 and K4 are derivations (finding 1 in section 3). By the app's per-slot logic a wipe made with that set would leave slots 3 and 4 keyed on such a card. This was not tried on a card in this unit. The complete set is in the `GET /api/keys` listing, under the `boltpoc-3` key set at version 1, and `/login` returns the derived K3 and K4 (`handlers/loginHandler.ts:80-87`).
4. The last two rows of the table derive keys from the deployment's issuer key. They serve cards this Worker issued. An old-family card is served by the `/api/bulk-wipe-keys` row with the bundled key selected, or by `/login`.

**What a card whose keys existed only in the lost database can do.** Nothing useful, and nothing can be done to it remotely. It still holds its keys and its old address. If its keys are derivable from a key in this repository, the table above recovers it. If they were random and no copy exists, nobody can wipe or reprogram it: the chip has no way in without K0. The upstream install guide warns about exactly this order of events: "Make sure to wipe your programmed cards before wiping the database" (`docs/DOCKER_INSTALL.md` in `boltcard/boltcard`).

**The export and backup paths**

- What they move: `GET /operator/cards/<uid>/export` returns the card's Durable Object rows: replay state, card state, configuration (K2, payment method, extra configuration) and the tap and transaction lists (`handlers/cardBackupHandler.ts:17-41`, `durableObjects/cardReplay/stateExportHandlers.ts:287-305`). `POST /operator/cards/<uid>/restore` writes them back (`handlers/cardBackupHandler.ts:43-84`).
- What they do not move: keys. No key other than K2 is stored, so no other key is exported. An export is enough to rebuild a card's row. It is not enough to recover a card. For that, the `keys/` files and the deployment secrets are the backup.
- Tests, by tier:
  - unit: `tests/cardBackupHandler.test.ts` (export, restore, round trip, `:26-225`);
  - real Durable Object and the in-memory mock, same steps on both (`tests/do/mockConformance.test.ts:77-102`): a case that sets K2 and a payment method, exports, imports the export unchanged and requires the re-export to equal it (`tests/do/mockConformanceCases.ts:1451-1462`);
  - integration, through the real router: `tests/integration/restore-contract.test.ts`, `restore-keeps-marker.test.ts` (`:31-70`), `f8-restore-numeric-contract.test.ts`;
  - browser: none. `tests/e2e/idempotency.spec.ts` uses export and restore only to prepare other tests.
- Gaps found:
  - The handler-level tests never look at K2 after a restore. In `tests/cardBackupHandler.test.ts` K2 appears only in the restore fixture (`:111-115`), and the round-trip test checks state, balance, counters, taps and transactions (`:180-225`). The storage-level case above would catch a lost K2, so the path is covered, one tier down.
  - No test was found that restores a card and then authenticates a tap with the restored K2.

## 5. What is safe to retire and what is not

| Piece | What depends on it | What breaks if it is removed today | Safe to remove when |
|---|---|---|---|
| The DNS record for `proxy.psbt.me` | No code. Only cards that still carry the address, and only in one sense: while the name exists, it is the one remaining way to serve them without rewriting each card. | Nothing that works today. A tap that now gets a Cloudflare error page would get a name-not-found error. | When the decision is "such cards will be rewritten, never served under the old name". That is the owner's decision, not a technical one. |
| The Cloudflare tunnel for `proxy.psbt.me` | Nothing. It has had no connection since about 2026-08-24 (issue #52). | Nothing. | Any time. Read the confirmation screen for the list of names the tunnel serves before deleting it. |
| The `proxy` payment method and its relay code | (a) any card row with `payment_method: "proxy"`: none is known, and none can survive from before 2026-08-26; (b) Cashu, which calls the same relay function; (c) the tests named in 1.1 and open finding C3FR-7. | Cashu cards stop paying if the relay function goes with it. | When the Cashu branch no longer calls the relay, the tests are retired with the code, and the owner has read the production index and found no `proxy` row. Not in this window. |
| The per-card key store (`keys/_percard_k.psbt.me.csv` and its bundled copy) | The per-card branch of `/login` and `/api/identify-issuer-key` for the 104 cards (`utils/cardMatching.ts:96-162`); `/api/keys` (`handlers/getKeysHandler.ts:26-34`); the switched-off fallback, whose K1 list comes from this file (`boltCardHelper.ts:48-52`). | The keys are not lost, because they derive from `boltpoc-3`. The documented one-line re-enable of the fallback (`docs/percard-fallback.md:75-76`) would stop working for these cards. | When the decision is "these cards will never tap here". Keep it until then. |
| The recovered keys in `docs/troublesome-cards.md:14-22` | No code. They record how the one card was recovered. | Nothing at runtime. The record of where K3 and K4 came from is lost. | Never needed at runtime. Removing them gains nothing: the card is wiped and the same keys follow from `boltpoc-3`. |
| The `Amperstrand/boltcard-proxy` repository and its Pages site | No code. | Nothing. The decryptor tool disappears. | Any time. Unrelated to the two above. |

**What cannot be retired.** Nothing technical blocks retirement. What is already gone, the machine and its database, cannot be brought back by any decision. What is still in the owner's hands is the name. Keeping it costs nothing and keeps one option open: point the name at this Worker and serve the old cards without rewriting them. That option needs a `/ln` path, the old family's K1 on the Worker's key list, a row and a payment method per card, and a route for the name. It was not costed here.

**Actions only the owner can take, in order**

1. In the Cloudflare dashboard, Zero Trust, Tunnels: find the tunnel behind `proxy.psbt.me`. Note its connectors (none expected) and every hostname it serves.
2. DNS: the records for `proxy.psbt.me` and for `k.psbt.me`.
3. Analytics for both names, if the plan keeps them: requests over the past months. No requests means no card in use still points there.
4. The production card index, for cards whose payment method is `proxy`. This needs a command against production, which this unit may not run.
5. Decide: retire (option A of issue #52), or serve the old cards under the name.
6. If retire: delete the DNS record, then the tunnel.
7. After that, a separate unit may remove the `proxy` payment method, under the conditions in the table.

## 6. What this window recommends doing now

- Change nothing in the code. The issue is answered without removing anything, and the per-card file is the recovery path for 104 cards.
- Decide about the name, not about the code: steps 1 to 6 above.
- Leave the relay's missing timeout with the unit that is already bringing the relay to the adapter contract (C3FR-7).
- Before an old card is wiped with `POST /api/keys`, take the key set from the `GET /api/keys` listing or from `/login` instead. It is the one with the right K3 and K4 (note 3 in section 4).
- Small corrections outside this unit's ownership are listed in its final report.

## Unknowns

- How many cards the old service issued and how many are in circulation.
- Whether any card other than `04C474FA967380` carries the `proxy.psbt.me` address.
- Which service keyed the 104 cards: the file is labelled as a `k.psbt.me` LNBits export, the one examined card pointed at `proxy.psbt.me`, and the repository records no link between the two.
- Whether any other card of that service was keyed randomly, in which case its keys went with the database.
- Whether `k.psbt.me` still runs, and what it would answer.
- Whether any production card row has `payment_method` set to `proxy` today.
- Which issuer key and K1 the production deployment holds. If the production issuer key were `boltpoc-3`, the Worker could already read the old cards.
- Whether the sample address in the decryptor tool means an LNBits instance once answered on `proxy.psbt.me`.
- Whether a reset with K3 = K1 and K4 = K2 behaves as the app's code reads on a real card of the 104. Read from code only.
- The reset logic was read in the owner's fork of the programmer app, not compared with the upstream app.

## How this was checked

- Read: the files cited above, at the commit this note was written on.
- Ran: one local derivation check over the per-card file (counts only, no key printed); one DNS lookup each for `proxy.psbt.me`, `k.psbt.me` and `boltcardpoc.psbt.me`; read-only GitHub API calls for issues #52 and #54, for the visibility of this repository, and for the upstream files named below. On 2026-12-15 (issue 177): read-only GitHub API calls for the parent of the programmer app's repository and of the Android app's repository, and a comparison of the two local checkouts' histories (no fetch; nothing written to either checkout).
- Did not: send any request to a `psbt.me` host; run anything against production; deploy; try anything on a physical card.

## Sources outside this repository

- Issue #52: https://github.com/Amperstrand/boltcard-cloudflareworker/issues/52
- Issue #54: https://github.com/Amperstrand/boltcard-cloudflareworker/issues/54
- `boltcard/boltcard` (commit `5564bd9`): https://github.com/boltcard/boltcard (README, `main.go`, `docs/SYSTEM.md`, `docs/DETERMINISTIC.md`, `docs/DEEPLINK.md`, `docs/DOCKER_INSTALL.md`)
- `lnbits/boltcards` (commit `49b5bab`): https://github.com/lnbits/boltcards (README, `views_lnurl.py`)
- `Amperstrand/boltcard-proxy`: https://github.com/Amperstrand/boltcard-proxy , deployed at https://amperstrand.github.io/boltcard-proxy/
- The bolty-rs runbook, `AGENTS.md:145`: local checkout `/root/src/bolty-rs`
- The programmer app, `app/components/ResetBoltcard.tsx`: local checkout `/root/src/bolt-card-programmer` at commit `561e3e9`, a fork of https://github.com/boltcard/bolt-card-programmer (GitHub's answer for the repository, read on 2026-12-15). An earlier version of this line named the Android app as the parent. It is not: that app is a different project, and its local checkout `/root/src/bolt-nfc-android-app` shares no commit with this one (compared on 2026-12-15).
