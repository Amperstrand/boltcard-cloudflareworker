# Payment intents — idempotent operator mutations and an honest settlement outcome model (unit C3c)

Branch `campaign/C3c-payment-intents`. Written before the implementation, as the brief
requires; the "fixed in" commits are recorded in `FAULT-FINDING-2.md`,
`FAULT-FINDING-3.md`, `FAULT-FINDING-6.md` and `FAULT-MATRIX.md`.

Three findings are addressed:

- `FAULT-FINDING-2` (High) — a retried operator top-up or POS charge applies twice.
- `FAULT-FINDING-3` (High) — a payment that settled at the node is recorded `failed`.
- `FAULT-FINDING-6` parts a and c — termination is not enforced inside the Durable
  Object financial handlers (TOCTOU) and not at all on `/lnurlp/cb`.

Claim semantics are unchanged by all of it: first-callback-wins, the bolt11 claim
commits before balance validation, a failed attempt still consumes the tap.

---

## 1. Idempotent operator top-up and POS charge (FAULT-FINDING-2)

### Decision — ADOPTED: a client-generated idempotency key

The operator page sends a fresh key (UUID v4 derived via `crypto.getRandomValues()`)
with every form submission. The Durable Object stores it on the transaction it writes
and answers a repeat of the same key with the ORIGINAL result instead of applying the
operation again. A request without a key behaves exactly as today.

### Contract

Request: an optional `idempotencyKey` (string, 1–128 characters) in the JSON body of
`POST /operator/topup/apply` and `POST /operator/pos/charge`; since #239 also in that of `POST /login`
with `action: "top-up"`, a top-up made from the login page.

Durable Object (`/credit`, `/debit`): additive column `transactions.idempotency_key`
plus a partial unique index over the non-null keys.

| Situation | Durable Object answer | Applied? |
|---|---|---|
| Key seen for the first time, operation valid | `200 {ok:true, balance, transaction}` | once |
| Same key again, same direction and amount | `200 {ok:true, balance, transaction, idempotentReplay:true}` — the original transaction id, amount, `balance_after` and `created_at` | no — the original result is returned |
| Same key again, different amount or direction | `409 {ok:false, reason:"Idempotency key already used for a different operation"}` | no |
| Key present but malformed (not a 1–128 character string) | `400 {ok:false, reason:"Invalid idempotency key"}` — refused rather than applied unprotected | no |
| Operation refused (invalid amount, insufficient balance, overflow, lifecycle) | the refusal as today; the key is NOT recorded | no — a retry is re-evaluated |
| No key | today's behaviour, byte for byte | as today |

The replay lookup runs before the balance checks, so a retry is answered with the
original success even when the balance has moved on since.

Handler and operator pages (`static/js/topup.js`, `static/js/pos.js`): a replay is
reported as the success it is (`200`, body carries `idempotentReplay: true`); a key
conflict is `409`. Note that a replay response's `balance` is the ORIGINAL
transaction's `balance_after`, not necessarily the card's current balance (which may
have moved or been voided since): the pages label a replay as showing its original
result, and API clients must not read a replay's `balance` as current. Life of a key
on the operator pages: one key per submission (stored in `#idempotency-key`), kept
unchanged across failed attempts (network drops, fetch rejections, non-409 refusals),
and replaced with a new key only after a `200` success or a `409` conflict so an
intentional next operation is distinct. The key lives in the page's form, not in storage: a reload or a navigation during a failed submission loses it, and a retry after that is unkeyed and applies again, as before the key existed. Insecure-origin behaviour (unit C3g, L3):
both pages derive the key with `crypto.getRandomValues` (available in both secure and
insecure HTTP contexts, falling back to `crypto.randomUUID` when present) inside the
submission `try` block so an error cannot wedge the page in its processing state; if
a context provides neither `crypto.getRandomValues` nor `crypto.randomUUID`, the page
omits `idempotencyKey` from the request body rather than throwing (falling back to
unkeyed behaviour). `pos.js` uses the same helper for `terminalId` initialization.
Pinned by `tests/e2e/idempotency.spec.ts` (top-up and POS charge dropped-response
retry and 409 conflict rotation on loopback),
`tests/do/idempotencyConcurrency.real.test.ts` (six concurrent same-key credits and
debits on the real SQLite DO), insecure-origin node tests in
`tests/topupHandler.test.ts` and `tests/pos.test.ts`, and the scratch-copy mutation
run recorded in the campaign evidence directory outside the repository
(`c3g-06-browser-teeth-mutation-RED.log`; mutating both pages to rotate the key on failure fails all 4 browser cases).

The marker `idempotentReplay` is the one field the replay answer adds to the original
body. Without it the handler could not tell "applied now" from "was already applied",
and would write a second audit entry for every absorbed retry.

### Alternatives considered

| Alternative | Verdict | Reason |
|---|---|---|
| A distinguishable "committed, response unknown" answer (e.g. 503 with `committed:true`) | Rejected as the fix | It informs the operator but does not make the retry safe; the operator still has to decide, and a script that retries on 5xx still applies twice. Nothing prevents adding it later on top. |
| Enabling `REPLAY_ENFORCE` | Rejected; stays the fallback | Owner decision, default OFF (`F-MIT-01` shows it blocks the retry). It refuses every repeated tap, and the same tap is legitimately used for several operator operations (top-up then charge, retry after a network error). |
| A key derived by the server (tap counter + amount) | Rejected | Merges two intentional identical operations made with one tap into one. |
| A separate idempotency table | Rejected | The transaction row IS the applied intent; a second table widens the export/import and reset surface for no gain. |
| Recording the key for refused operations too | Rejected | A refusal changes nothing, so re-evaluating a retried refusal is safe and friendlier (a top-up retried after another top-up succeeds). |
| A time-to-live on keys | Rejected | Adds a silent expiry after which a retry applies again; the key lives as long as its transaction row. |

### What remains manual

- API clients and scripts that send no key keep today's behaviour. Sending a key is
  what makes a retry safe.
- The audit log is at-least-once on the handler side: an operation whose first
  attempt committed but whose answer never reached the handler is audited once, at
  the retry. In the narrow window "audited, then the response was lost" it is audited
  twice, the retry marked `idempotentReplay`. The card ledger itself is exactly-once.
- The shift summary is exactly-once for an operation that carries a key (D-039): the
  record is named after the uid, the action and the key, so every answer rewrites one
  record, and the first shift to count it leaves `shift_owned:<hash>` so a retry
  answered in another operator session adds nothing there. An operation sent without
  a key is counted once per answer, as before.
- What the summary does not cover. The mark and the record are two writes to an
  eventually consistent store: a retry that reaches another edge within about a
  minute of the first record, in another shift, can leave a record under both
  shifts. The venue totals still count it once; the two single-shift reports each
  show it. A restore of a card drops its stored idempotency keys, so a request
  re-sent with an old key after a restore is applied again by the ledger and not
  counted again by a summary whose mark is still within its 90 days. A retry that
  arrives after the 90 days is counted as a new operation, as the first record has
  expired.
- The operator state restore (`POST /operator/cards/:uid/restore`) does not re-import
  idempotency keys (they are exported, not restored). After a restore, a retry of a
  pre-restore request is a new operation.

---

## 2. Settlement outcome model (FAULT-FINDING-3)

### The five outcomes

| # | Outcome | What the Worker can know | What it records (tap row) | Wallet reply | What cardholder and operator see | What reconciles it |
|---|---|---|---|---|---|---|
| 1 | Request not transmitted | The failure happened before the outbound call was invoked (missing or invalid backend configuration, unsupported method, or the transmission marker could not be written) | `status = failed`, `transmitted` empty | the refusal it gets today (400 / 500) | `failed` — nothing could have been paid | nothing to reconcile |
| 2 | Transmitted, rejected by the node | The node answered with a non-2xx status carrying its JSON-RPC error object (finite numeric `code` and string `message`, D-032), or a non-201 2xx whose body positively reports `status: "failed"` | `status = failed`, `transmitted = 1` | the node's status, as today | `failed` — the node says it did not pay | nothing to reconcile |
| 3 | Accepted, outcome unknown | `fetch()` was invoked and rejected for any reason (network failure, timeout/abort spanning headers and body read — D-033, or runtime transport error — C3c L5); a 3xx redirect (`redirect: "manual"`, D-031); a non-2xx whose body cannot be read or is not the node's JSON-RPC error object (finite numeric `code` and string `message`, D-032); or the node answered 201 "pending", an unreadable 201, or another 2xx that did not positively report `status: "failed"` | `status = unknown` (NON-terminal), `transmitted = 1` | 500 "Payment request failed", 202 "Payment not completed", or the node's status, as today | `unknown` — may or may not be paid | MANUAL: look the invoice up at the node (below) |
| 4 | Accepted and settled | The node answered 201 with `status: "complete"` | `status = completed`, `transmitted = 1` | 200 OK | `completed` | nothing to reconcile |
| 5 | Settled but local persistence failed | The node answered 201 complete, then the final tap write failed | the row stays `paying` with `transmitted = 1` | 200 OK (the wallet is paid) | `paying` — non-terminal, in flight | MANUAL: the node shows it paid; the record needs correcting |

### What the model is

- **Transmission is recorded separately from settlement.** `taps.transmitted` is an
  additive column. It is written, together with `status = paying`, immediately BEFORE
  the outbound call. If that write fails the payment is not sent (fail closed, like
  the tap recording it follows).
- **`unknown` is a new, non-terminal tap status.** It replaces `failed` for every
  case where the Worker cannot back the claim "this was not paid".
- **"Never left" and "no answer" are distinguishable.** Outcome 1 is `failed` with no
  transmission marker; outcome 3 is `unknown` with the marker. A crash in the middle
  of a payment leaves exactly what the Worker knew: `paying` + marker = in flight,
  outcome unknown; `pending` without a marker = nothing was sent.
- **What the Worker cannot know, it does not claim.** A rejected `fetch` may mean the
  request never left or that the answer was lost; the runtime does not expose the
  difference. Both are recorded as outcome 3, never as "not paid".
- Claim behaviour is unchanged. An `unknown` tap is not claimable again: a retry of
  the same callback is refused 409 like every other attempted callback.
- **State export and restore (C3c L2).** `POST /operator/cards/:uid/restore`
  (`/import-state`) restores `taps.transmitted` when present (additive; older
  exports omitting the column default to `NULL`), so an in-flight `paying` or
  `unknown` tap keeps its transmission marker across a restore.
  `transactions.idempotency_key` is intentionally **not** restored — after a
  restore, a retry of a pre-restore keyed operator top-up or POS charge is
  treated as a new operation (section 1, "What remains manual").
- The per-version counter marks are not restored either, and a settled tap stays
  refused without them: a restored `taps` row carries no key version and counts
  as a claim for every version (`tests/integration/claimVersions.test.ts`, the
  restore case, green in every gate). The review of C3f read this as an open
  replay window (its M1); the test says otherwise, and this sentence is here so
  the next reader does not have to re-derive it. The "transmitted" marker is
  informational: nothing in the settlement path reads it to refuse a re-send.
- Analytics: an `unknown` tap counts in the totals and in no status bucket, exactly
  like `read`, `paying` and `expired` rows do today.

### What the falseness was

`handlers/lnurlHandler.ts` mapped every non-success onto the terminal `failed`:
transport failure, unreadable success body, pending status. The durable record said
"not paid" about a payment that had gone through, and it looked identical to a
payment that had never been sent.

### No exactly-once claim

Nothing here makes the external payment exactly-once. It makes the record true. The
Worker sends each tap's payment at most once because the claim is consumed first; it
does not know, for outcome 3, whether that one send paid.

### Reconciliation — NOT built in this unit (TODO, owner decisions)

Specified, not implemented:

- **CLN REST**: look the invoice up with the node's payment listing (`bolt11` filter,
  read-only rune capability) and read `status` (`complete` / `pending`) and
  `payment_preimage`; settle the tap as `completed` or `failed` accordingly.
- **proxy**: depends on the upstream (LNBits-style) invoice lookup; the Worker holds
  only the relayed reply, so a lookup endpoint and its credentials are an owner
  decision.
- **Cashu**: the melt-quote status of the mint, via lnforward; out of this Worker's
  hands entirely.
- **Backend idempotency**: measured on regtest by unit B3 — a repeated `pay` for an
  already-settled invoice is not refused: it answers `201 complete` again and settles
  once. Unit C3f refuses a fresh-counter tap carrying an invoice the card already
  settled (section 5). That is not a retry of an `unknown` tap: none is built.

Owner decision points:

1. May the Worker query the node on its own initiative (read-only rune capability)?
2. How long does an `unknown` tap stay open before an operator must resolve it?
3. Is an operator action needed to mark an `unknown` tap paid or unpaid, with a note?
4. Measure on regtest whether `pay` on an already-paid invoice is refused. (Done by
   unit B3: not refused — `201 complete`, settled once.)

Until then every outcome-3 tap is resolved by hand: take the `bolt11` from the tap
record, look it up at the node, correct the record.

### Log field

The fakewallet settlement lines logged `amountMsat: Math.round(amount / 1000) * 1000`,
which rounds to whole satoshis and back — a 10 msat withdrawal logged as
`amountMsat: 0`. They now log the amount in the unit the field names. The debit
itself was always right.

---

## 3. Lifecycle gate inside the Durable Object (FAULT-FINDING-6 a, c)

- `/debit` and `/credit` refuse a card whose lifecycle state is not on the
  `canWithdraw()` allow-list — `terminated`, `wipe_requested`, and unknown states —
  with 403 and the same reasons the withdrawal callback uses. A card without a
  `card_state` row is `new` and is served. This closes the window between the
  handler's `/card-state` check and the `/debit` that follows it.
- `/lnurlp/cb` now resolves the card with its state and applies the same
  `canWithdraw()` gate before any upstream call.
- Operator handlers answer 403 for these refusals (previously the refusal would have
  been a 500, because the Durable Object answers them in the body and the handler
  mapped every non-insufficiency to 500).

---

## 4. What changes for an API client

Listed in the unit report; summarised here.

- `POST /operator/topup/apply`, `POST /operator/pos/charge`: new optional request
  field `idempotencyKey`; new response field `idempotentReplay` when a retry was
  absorbed; new 409 on a key conflict; 403 (was a debit that should not have
  happened) for a card terminated between the check and the debit.
- `POST /credit`, `POST /debit` (Durable Object): new optional `idempotencyKey`;
  `idempotentReplay` in the answer; 409 on conflict; 400 on a malformed key; 403 for
  a terminated or wipe-requested card.
- Tap records: new status `unknown`, new column `transmitted` in the state export.
- Manual top-up from the login page (`POST /login`, `action: "top-up"`) on a
  terminated, wipe-requested, or unavailable card is now refused with `403` and
  the Durable Object's lifecycle refusal reason (it reached `/credit` without a
  card tap; C3c L4).
- `POST /login` with `action: "top-up"` (a top-up from the login page): since #239
  the same optional `idempotencyKey`, the same `idempotentReplay` and the same 409;
  the page keeps one key per card and amount across retries (issue #238, D-047).

---

## 5. As built (unit C3c)

Commits on `campaign/C3c-payment-intents`: design `ee39d99`; FINDING-6 a/c `d835700`;
FINDING-2 `0bbc4a5`; FINDING-3 `2e98fc2`.

### Idempotency (`0bbc4a5`)

- `transactions.idempotency_key` + partial unique index
  `transactions_idempotency_key ... WHERE idempotency_key IS NOT NULL`. A database
  written by the previous code is upgraded in place by `initCardReplaySchema`
  (pinned by the in-place upgrade tests in `tests/cardReplayDO.test.ts`).
- The replay is answered BEFORE the lifecycle and balance checks, and only after the
  key is validated: a retry reports an operation that is already done, so it gets the
  original result even if the balance has moved on or the card was terminated since.
  A key that was never recorded (the operation was refused) meets those checks again.
- The operator pages keep one key per form submission across failed attempts and
  take a new one after a success or a 409. An API client that sends no key gets
  today's behaviour byte for byte.

### Settlement (`2e98fc2`)

- The marker is its own Durable Object route, `POST /mark-transmitted {counter}`: one
  statement sets `transmitted = 1` and `status = 'paying'`. It does not reuse
  `/update-tap-status`, so a failure of the final status write leaves exactly
  outcome 5 and a failure of the marker leaves exactly outcome 1.
- Fakewallet cards record no transmission: the "backend" is the Durable Object's own
  balance, there is no external call to lose, and the outcome is always known.

### Two registered expectations that the as-built model changes

1. **The "never transmitted" twin of `fault-3-a`** (`network_error`, ground truth:
   nothing left) was registered to stay `failed`. It cannot: from inside the Worker
   it is the same event as "the node paid and the answer was lost" (both are `fetch`
   rejecting with a `TypeError`). Recording it `failed` would keep exactly the false
   record FINDING-3 is about, for the other case. Both are `unknown` with
   `transmitted = 1`; the ground truth is still asserted by the harness
   (`settledExternally` 0). Same change, deliberately, for `F-EXT-02`.
2. **A non-2xx with an unreadable or non-JSON-RPC-error body** (`F-EXT-06`, a 502 from a
   proxy, Cloudflare 520/522/524 HTML, API-gateway JSON such as `{"message":"..."}`, or an
   unreadable 500) is recorded `unknown` with `transmitted = 1` since unit C5 (D-032;
   previously `failed` under C3c/C3f): only a non-2xx carrying the node's own JSON-RPC
   error object (finite numeric `code` and string `message`) counts as the node's refusal
   (`failed`). Remaining corner: an intermediary that answers with the same shape as the
   node's error, a numeric `code` and a string `message` (for example a flattened JSON-RPC
   error or a gateway that serialises its own status), is recorded `failed`, because the
   Worker has nothing else to go on. Likewise, `fetch()` sets `redirect: "manual"` and any 3xx redirect is
   recorded `unknown` with `transmitted = 1` (D-031), and `FETCH_TIMEOUT_MS` spans both
   headers and body read (D-033). Wallet replies stay unchanged (`500 "Payment request
   failed"` on a redirect or unreadable body; the upstream status when a JSON body was
   read). Whether direct connections to CLN REST accept with 201 only remains **unverified
   against a real node** (independent review of C3c, finding M1; B3 observed 201 for
   complete and 500/401/403 for errors on CLN v26.06, and did not observe a 202 pending).
   Unit C3f classifies every non-201 2xx (including 202 `{"status":"pending"}` and
   unreadable 2xx bodies) as `unknown` unless the body positively reports
   `status: "failed"`, keeping the wallet reply unchanged.
3. **A refused outbound call** (`F-EXT-10`: an unregistered host, which the harness refuses
   before anything leaves) is recorded `unknown` with the marker, where it was `failed` before
   unit C3f. The Worker cannot tell a refusal before sending from a lost answer, so every
   rejection of that call takes the conservative status. The ground truth is unchanged: 0 external
   settlements and a balance of 0. Retargeted on the trunk when the fault tier went red on the
   lane's branch.

`F-EXT-04`, `F-EXT-05` and `F-RST-02`/`F-RST-03` were pinned on `pending` for an
in-flight or unsettled tap; they now assert `paying` + `transmitted = 1`, which is
the point of the marker: a crash mid-payment is distinguishable from a payment that
never started.

### Follow-ups (not in this unit)

- `handlers/loginActions.ts:133` `amountMsat` rounding bug in the manual top-up
  path: fixed in unit C3f (C3c L4).
- Reconciliation of `unknown` taps waits on the owner decisions listed in section 2.
  The repeated-`pay` measurement was taken by unit B3 (section 5).
- A state restore drops idempotency keys (section 1, "What remains manual"). Still
  true after unit C3f, which restores only `taps.transmitted` (C3c L2).

### Review follow-ups fixed in unit C3f (`campaign/C3f-settlement-fixups`)

- **C3c L1** — `POST /mark-transmitted` answers `404 {updated:false}` when no tap row
  matches, and the Worker treats anything but `200 {updated:true}` as a marker that was
  not written: nothing is sent, the tap is `failed`, `transmitted` stays empty.
- **C3c L5** — every `fetch()` rejection after the marker is written is `unknown`
  (table row 3), whatever the rejection's type.
- **C3c L4** — a lifecycle refusal of the manual top-up (`POST /login`) answers `403`
  with the Durable Object's reason instead of `500` (section 4).

### An invoice this card already settled (B3 duplicate debit)

Measured on regtest by unit B3: a repeated `pay` for an already-settled bolt11 answers
`201 complete` again and does not pay a second time (`doc/pay.7.md:18`; the runner
counts the node's completed payments for the invoice). The Worker cannot tell that
answer from a payment, so a fresh-counter tap carrying the same invoice became a second
`completed` withdrawal record for one real payment. No balance is debited on the CLN REST path:
the wrong entry is in the ledger of completed withdrawals (review of C3f, L1).

- Before it sends a CLN REST payment request, the Worker asks the Durable Object
  (`POST /find-settled-invoice {bolt11}`) whether an earlier tap on the card
  `completed` with exactly that invoice. Bech32 is case-insensitive; so is the compare.
- If so, the callback answers like a replay — `409 {"status":"ERROR","reason":"Invoice
  already settled"}` — nothing is marked transmitted, the node is not called, and the
  tap is recorded `failed`, never `completed`.
- Taps that failed, or whose outcome is `unknown`, do not count: a retry of those is a
  payment attempt, not a duplicate. **Residual**: when an earlier attempt for the same
  invoice ended `unknown`, or is still in flight, and did settle, a fresh-counter retry
  is still sent and the node's `201 complete` records a second completed withdrawal. Closing that
  takes the reconciliation of section 2, or a decision to refuse retries while an
  earlier attempt for the invoice is unresolved.
- If the lookup itself fails, nothing is sent: 500 "Replay protection unavailable",
  `failed`, nothing transmitted.
- Fakewallet cards are unchanged. There is no external settlement there, so the same
  invoice on a fresh tap is a new internal debit, as before.

### The node's search is bounded by `retry_for` (B3 trade-off, D6)

The CLN REST payment request carries `retry_for: 8` — `FETCH_TIMEOUT_MS` (10 s) less
two seconds. CLN keeps finding routes and retrying until that many seconds have
passed, 60 by default (`doc/pay.7.md:29`). At the default, a payment the node was
still retrying at 10 s was cut off by the Worker's own timeout and recorded
`unknown`, while the node's search went on and could still settle it. Inside the
Worker's window, a route that is found and keeps failing is meant to end with the
node's own refusal before the Worker stops waiting — a `failed` tap, not an
`unknown` one. This does not change what an `unknown` tap means (table row 3), and
the outbound timeout itself is untouched (`ADAPTER-CONTRACTS.md` §3).

Measured on regtest (CLN v26.06, 2026-12-12, ad-hoc probe on the two-node stack
of `tests/regtest/docker-compose.bcw.yml`; script, test and log in the evidence
directory, `c3f-07-retryfor-probe*`):

- **An attempt already in flight is not cut off.** Payee frozen after the channel
  was up: `/v1/pay` with `retry_for: 8` was still open at the Worker's 10 s
  timeout; the Worker recorded `unknown` (nothing transmitted again), `listpays`
  said `pending`, and the payment was `complete` once the payee resumed. The
  control without `retry_for` behaved the same. So `retry_for` does not turn this
  case into a `failed` tap — which is right, because the payment did settle.
- **No usable path is refused at once.** Payee stopped: code 205, "All 1 channels
  to the source are disabled", in 20 ms, with or without `retry_for`.
- **Not reproduced:** the retry loop itself — a route that is found and keeps
  failing quickly. It needs a third node. The benefit of `retry_for` rests on
  the node's documentation, not on a measurement.

**The cost, and what is not measured (review of C3f, M2).** Before this change
the node searched for up to 60 s, and a route found between 8 s and 60 s settled
behind an `unknown` tap. Now the node stops at 8 s, so the same payment ends
`failed` and the wallet is told `Payment failed with status 500` (that answer
was never observed on the stack; it is inferred from a non-2xx being recorded
`failed`). So this is a documented, unmeasured trade-off in the production
request shape, and it is the owner's to revisit: accept a lower success rate on
slow routes for a definitive status, raise `FETCH_TIMEOUT_MS` above the node's
window, or send no `retry_for`. The bound never goes below one second
(`clnRetryForSeconds`, review of C3f, L6).

**One failure the Worker can prove (review of C3f, L4).** A CLN REST host that
is not a usable http(s) node address is refused `400` and recorded `failed`
before anything is looked up or marked: it must parse, carry no credentials,
and carry no `?` and no `#` at all (a bare delimiter reads as an empty query or
fragment). The request is then built from the parsed address: the node's origin,
its path without trailing slashes, and the pay path. Three earlier fixes were
insufficient, each found by the review of the one before: asking only whether the
address parses let `host:port` through (it parses with the host as its scheme);
parsing the address alone let a trailing space through; and appending the pay
path to the raw string let a bare `?` or `#` through. This is the only pre-send
failure beyond missing configuration, a failed settled-invoice lookup and a
failed marker, and apart from the deliberate refusal of an invoice this card
already settled. The log line that names the node carries its origin only, and a
runtime message is redacted of the request's own strings when they are quoted
verbatim (with or without their scheme) and of any URL written with its scheme.
An address that ends in a space or in another control character the parser
strips is accepted: the request is built from the parsed address and is well
formed.
