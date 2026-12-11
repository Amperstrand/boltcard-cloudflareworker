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

The operator page sends a fresh key (`crypto.randomUUID()`) with every form
submission. The Durable Object stores it on the transaction it writes and answers a
repeat of the same key with the ORIGINAL result instead of applying the operation
again. A request without a key behaves exactly as today.

### Contract

Request: an optional `idempotencyKey` (string, 1–128 characters) in the JSON body of
`POST /operator/topup/apply` and `POST /operator/pos/charge`.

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

Handler: a replay is reported as the success it is (`200`, body carries
`idempotentReplay: true`); a key conflict is `409`; the operator pages keep the key
across failed attempts of one submission and drop it after a success or a conflict,
so an intentional second top-up is a new operation.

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
- The audit log and the shift summary are at-least-once on the handler side: an
  operation whose first attempt committed but whose answer never reached the handler
  is audited once, at the retry. In the narrow window "audited, then the response
  was lost" it is audited twice. The card ledger itself is exactly-once.
- The operator state restore (`POST /operator/cards/:uid/restore`) does not re-import
  idempotency keys (they are exported, not restored). After a restore, a retry of a
  pre-restore request is a new operation.

---

## 2. Settlement outcome model (FAULT-FINDING-3)

### The five outcomes

| # | Outcome | What the Worker can know | What it records (tap row) | Wallet reply | What cardholder and operator see | What reconciles it |
|---|---|---|---|---|---|---|
| 1 | Request not transmitted | The failure happened before the outbound call was invoked (missing or invalid backend configuration, unsupported method), or the transmission marker could not be written | `status = failed`, `transmitted` empty | the refusal it gets today (400 / 500) | `failed` — nothing could have been paid | nothing to reconcile |
| 2 | Transmitted, rejected by the node | The node answered and its reply carries the node's own error object (a JSON `code`) | `status = failed`, `transmitted = 1` | the node's status, as today | `failed` — the node says it did not pay | nothing to reconcile |
| 3 | Accepted, outcome unknown | The call was invoked and no usable answer came back: the connection failed, the node answered "pending", the body could not be read, or the status was an error without a node error object | `status = unknown` (NON-terminal), `transmitted = 1` | 500 "Payment request failed" or 202 "Payment not completed", as today | `unknown` — may or may not be paid | MANUAL: look the invoice up at the node (below) |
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
- **Backend idempotency**: whether a real CLN node refuses or duplicates a repeated
  `pay` for the same invoice is UNTESTED. No automatic retry of an `unknown` tap may
  be built before that is measured on regtest.

Owner decision points:

1. May the Worker query the node on its own initiative (read-only rune capability)?
2. How long does an `unknown` tap stay open before an operator must resolve it?
3. Is an operator action needed to mark an `unknown` tap paid or unpaid, with a note?
4. Measure on regtest whether `pay` on an already-paid invoice is refused.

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
- Manual top-up from the login page on a terminated or wipe-requested card is now
  refused (it reached `/credit` without a card tap).
