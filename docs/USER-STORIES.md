# User stories and what proves them

This document lists what each kind of user can do with the boltcard Worker, the acceptance
criteria for it, and the test that proves it. It is written for four roles: **cardholder** (CH),
**operator** (OP), **auditor / accountant** (AU) and **integrator** (IN).

**What was checked, and where.** Every test cited under *Proven by* was run and passed on the tree this document
is part of. The browser specs were not run one spec at a time for every citation: they ran together, as one
browser suite against an isolated local Worker, so a browser citation means "passed in that run". The files that
the fix for issue #154 touched were run on their own as well. Citations were checked against upstream `main` at
commit `4904121` (the merge of pull request #151) plus the additions of the branch that first wrote this document,
which are one test file, `tests/integration/audit-and-shift-reports.test.ts`, and this document, and plus the fix
for issue #154, which changes `handlers/reportsHandler.ts`, `routes/public.ts` and
`handlers/testErrorHandler.ts` and adds browser scripts under `static/js/`. This document records no hash of this
branch's own commits on purpose: the exact `HEAD` of every verification run is the first line of that run's log
in the lane's evidence directory. Section [Verifying the citations](#verifying-the-citations) gives the commands.

## How to read a citation

A citation names a file and the exact title of one test in it. The tier of the file decides what the
proof covers:

| Tier | Files | What it proves | What it does not prove |
|---|---|---|---|
| Unit | `tests/*.test.ts` | The handler's decision, against in-memory doubles for KV and the Durable Object | Routing, the real Durable Object, the real KV API |
| Integration | `tests/integration/*.test.ts` | The real router and the real Durable Object, with in-memory KV | External payment services (their adapters are faked) |
| Browser | `tests/e2e/*.spec.ts` | A real browser against an isolated local Worker | A physical card, a real reader, real Lightning |
| Fault | `tests/fault/*.fault.ts` | Behaviour under an injected failure, as observed today | That the observed behaviour is the wanted behaviour |

The browser suite simulates cards. In the routine local run 15 browser tests skip: 11 in
`tests/e2e/hardware-*.spec.ts`, which need a USB card reader, and 4 in `tests/e2e/dashboard.spec.ts`,
which the file skips as dependent on live relays. No story below cites a skipped test.

## Posture notes that change what a story means

- **A repeated tap is not refused at step 1 by default.** Counter replay enforcement is off: the
  same tap is answered again, because wallets re-read a card before they pay. A payment is still
  made at most once, because the callback claims the tap. Stories CH-01 and CH-02 are about the
  payment, not about refusing the repeated read. The posture is pinned by
  `tests/conformance/counterBoundaries.test.ts` — "default posture (REPLAY_ENFORCE unset): a repeated tap is still answered 200".
- **A refund credits the card.** `/operator/refund` adds the amount back to the card's balance.
  The reports count a refund as cash leaving the till. Which of the two is right is an open owner
  decision, recorded in `docs/engineering-campaign/evidence/C/REFUND-SEMANTICS-DECISION.md`.
  The stories below state the behaviour that exists today.
- **Key retrieval is public in the default posture.** Anyone who knows a card's UID can fetch its
  keys (story IN-03). That is deliberate, for compatibility with Bolt Card Writer, and a test
  pins it.

## Cardholder

### CH-01 Withdraw by tapping the card
As a cardholder, I want to tap my card on a wallet, so that I can pay without typing anything.
- Given an active card with a balance, when a wallet reads the tap and calls back with an invoice, then the withdrawal is paid and the balance is lower afterwards.
- Proven by: `tests/integration/lifecycle.test.ts` — "step 8: full LNURL payment flow (tap → invoice → callback)"; `tests/integration/lifecycle.test.ts` — "step 9: verify balance decreased after LNURL payment"

### CH-02 A tap is paid at most once
As a cardholder, I want a tap to pay once however many times it is presented, so that I cannot be charged twice for one action.
- Given a card with a balance, when the same callback arrives twice, at the same time or one after the other, then exactly one is paid and the balance is reduced once.
- Proven by: `tests/integration/load.test.ts` — "fires 2 concurrent callbacks per card — exactly 1 succeeds (no double-debit)"; `tests/integration/claimOrder.test.ts` — "B: explicit success-path replay — exact duplicate callback is rejected"

### CH-03 See my balance and card state
As a cardholder, I want to see my balance and whether my card is active, so that I know what I can spend.
- Given a card, when I open its card page, then I see the balance, the state and the UID.
- Proven by: `tests/e2e/cardholder-selfservice.spec.ts` — "card info API returns balance, state, and UID"; `tests/integration/user-stories.test.ts` — "returns correct balance after top-up"

### CH-04 See my transaction history
As a cardholder, I want a list of my past transactions, so that I can check each one.
- Given a card that has been used, when I open its card page, then the transaction history is shown.
- Proven by: `tests/e2e/cardholder-selfservice.spec.ts` — "card info API returns transaction history"

### CH-05 Get a receipt
As a cardholder, I want a receipt for a charge, so that I can claim expenses.
- Given a charge, when I open its receipt, then a formatted receipt is returned.
- Proven by: `tests/e2e/cardholder-selfservice.spec.ts` — "receipt API returns formatted receipt for a charge"

### CH-06 Lock a card I have lost
As a cardholder, I want to lock my card from the card page, so that whoever finds it cannot spend my balance.
- Given an active card in my hand, when I confirm the lock, then the card is terminated and later transactions are refused.
- Proven by: `tests/integration/user-stories.test.ts` — "locks a card via POST /api/card/lock"; `tests/e2e/cardholder-selfservice.spec.ts` — "card lock prevents further transactions"

### CH-07 Reactivate a card I find again
As a cardholder, I want to reactivate a card I locked, so that I can use its remaining balance.
- Given a locked card, when I reactivate it, then it is active again and works on the next tap.
- Proven by: `tests/integration/user-stories.test.ts` — "reactivates a locked card via POST /api/card/reactivate"; `tests/integration/lifecycle.test.ts` — "step 15: reactivated card works after re-tap"

### CH-08 Only my card can act as my card
As a cardholder, I want a forged or damaged tap to be refused, so that nobody can act as me.
- Given a tap whose cryptographic check fails or whose parameters are missing, when it is used to lock the card, then it is refused with 403 or 400.
- Proven by: `tests/integration/user-stories.test.ts` — "rejects lock with wrong CMAC (403)"; `tests/integration/user-stories.test.ts` — "rejects lock with missing params (400)"

### CH-09 Pay at a till
As a cardholder, I want to tap my card at a till, so that I can pay the amount the operator enters.
- Given a card with enough balance, when the operator enters an amount and I tap, then that amount is charged.
- Proven by: `tests/e2e/user-stories.spec.ts` — "US3: Customer pays 3000 msat at POS terminal"; `tests/integration/lifecycle.test.ts` — "step 6: POS charge 1000 credits"

### CH-10 Never be charged more than my balance
As a cardholder, I want a charge above my balance refused, so that I cannot go into debt.
- Given a card, when a charge larger than its balance is attempted, then it is refused with 402.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "POS charge with insufficient balance returns 402"; `tests/integration/adversarial.test.ts` — "rejects POS charge exceeding balance (402)"

### CH-11 Spend my whole balance
As a cardholder, I want to be able to spend exactly what is left, so that no small amount is stranded.
- Given a card, when the charge equals the balance, then the charge succeeds.
- Proven by: `tests/e2e/user-stories.spec.ts` — "US13: Customer spends entire balance (charge equals balance)"

### CH-12 Get a refund onto my card
As a cardholder, I want a refund added back to my card, so that a returned purchase restores my balance.
- Given a charge, when the operator refunds all or part of it, then the refunded amount is back on the card.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "full refund restores balance"; `tests/e2e/financial-flows.spec.ts` — "partial refund credits proportional amount"

### CH-13 Prove who I am with a tap
As a cardholder, I want to tap my card to prove my identity, so that I can enter without a badge.
- Given a card that has been enrolled, when I tap it on the identity page, then it is verified; given a card that has not been enrolled, then verification is refused.
- Proven by: `tests/integration/user-stories.test.ts` — "verifies enrolled card with verified:true"; `tests/integration/user-stories.test.ts` — "refuses unenrolled card with verified:false by default"

### CH-14 Get one-time codes for second-factor login
As a cardholder, I want my card to produce one-time codes, so that I can use it as a second factor.
- Given a valid card, when I tap it on the 2FA page, then time-based and counter-based codes are returned.
- Proven by: `tests/integration/user-stories.test.ts` — "returns TOTP and HOTP codes for valid card"

### CH-15 Hold a verifiable credential
As a cardholder, I want a signed credential issued when I tap, so that I can carry an attestation about me.
- Given a card, when I tap it on the credential page, then a verifiable credential is issued.
- Proven by: `tests/e2e/user-stories.spec.ts` — "US17: Card holder taps card and receives a verifiable credential"

### CH-16 Show the credential to someone else
As a cardholder, I want a third party to be able to check my credential, so that they can trust it without asking the service.
- Given an issued credential, when a third party checks its signature, then it verifies; given a credential that was altered, then the check fails.
- Proven by: `tests/e2e/user-stories.spec.ts` — "US18: Third party verifies the credential signature"; `tests/e2e/credential-flows.spec.ts` — "verify rejects tampered JWT"

### CH-17 Choose the proof format
As a cardholder, I want the credential in more than one proof format, so that I can use the one a verifier accepts.
- Given a card, when I issue a credential as EdDSA, as a Data Integrity proof, or as a selective-disclosure JWT, then each one verifies.
- Proven by: `tests/e2e/user-stories.spec.ts` — "US19: Credential issued with EdDSA algorithm verifies correctly"; `tests/e2e/user-stories.spec.ts` — "US20: Credential issued as Data Integrity proof with JCS+Ed25519"; `tests/e2e/user-stories.spec.ts` — "US21: Credential issued as SD-JWT with selective disclosures"

### CH-18 Link my card to a Nostr identity
As a cardholder, I want to link my card to my Nostr identity and undo that later, so that my credentials can carry it only while I want them to.
- Given a browser with a Nostr extension, when I tap and approve, then the card is linked; when I unpair, then the link is removed.
- Proven by: `tests/e2e/user-stories.spec.ts` — "US23: Card holder pairs their card to a Nostr identity"; `tests/e2e/nostr-pairing.spec.ts` — "unpair removes Nostr identity from card"

### CH-19 Try the system without a physical card
As a cardholder, I want a virtual card in the browser, so that I can try tapping before I have hardware.
- Given a virtual card, when I tap it, then a withdrawal request is returned just as from a physical card.
- Proven by: `tests/e2e/virtual-card.spec.ts` — "0.3 - Tap virtual card sends LNURLW request and gets withdrawRequest"

### CH-20 Open my card page from a link
As a cardholder, I want the card page to accept the card from a link, so that it works where Web NFC is unavailable.
- Given a link that carries the card, when I open it in a browser, then the card is shown without waiting for NFC and the first balance fetch succeeds.
- Proven by: `tests/e2e/card-tap-url.spec.ts` — "shows the card from the URL without waiting for NFC, asks for the reader once, and the first /card/info fetch succeeds even with an active service worker"

## Operator

### OP-01 Log in with the operator PIN
As an operator, I want to log in with a PIN, so that only staff reach the till.
- Given the operator login page, when I enter the right PIN, then I am taken to the till; when I enter a wrong PIN, then the form comes back with an error.
- Proven by: `tests/e2e/operator-ui.spec.ts` — "should login with valid PIN and redirect to POS"; `tests/integration/csrf.test.ts` — "POST /operator/login with wrong PIN → 200 (re-renders with error)"

### OP-02 Keep operator pages closed to others
As an operator, I want the operator pages to refuse visitors without a session, so that nobody off the street can use the till.
- Given no operator session, when I open an operator page, then I am sent to the login page.
- Proven by: `tests/e2e/operator-ui.spec.ts` — "unauthenticated access to /operator/topup redirects to login"; `tests/integration/csrf.test.ts` — "GET /operator/topup without session → 302 redirect"

### OP-03 Log out
As an operator, I want to log out, so that the next person at the till cannot act as me.
- Given a logged-in session, when I log out, then the session is cleared and I am back at the login page.
- Proven by: `tests/e2e/operator-ui.spec.ts` — "Logout clears session and redirects to login"

### OP-04 Have my forms refuse cross-site requests
As an operator, I want state-changing forms to refuse requests without the CSRF token, so that another site cannot trigger a top-up or a charge in my browser.
- Given a logged-in session, when a top-up or a charge is posted without a valid CSRF token, then it is refused with 403.
- Proven by: `tests/integration/csrf.test.ts` — "POST /operator/topup/apply without CSRF token → 403"; `tests/integration/csrf.test.ts` — "POST /operator/pos/charge with wrong CSRF token → 403"

### OP-05 Program a card with the keys the Worker delivers
As an operator, I want a card programmed with keys the Worker delivered for that card, so that the Worker recognises its taps.
- Given a pull payment, when a card is provisioned through the pull-payments API, then the Worker holds that card's keys and state.
- Proven by: `tests/integration/lifecycle.test.ts` — "step 1: provision card via pull-payments API"

### OP-06 Activate a card on its first tap
As an operator, I want a programmed card to become active on its first tap, so that I need no separate activation step.
- Given a card whose keys were delivered, when it is tapped for the first time, then it becomes active.
- Proven by: `tests/integration/lifecycle.test.ts` — "step 2: first tap (keys_delivered → active)"

### OP-07 Top up a card
As an operator, I want to add balance to a card, so that a customer can load it with me.
- Given an active card, when I top it up, then its balance rises by that amount.
- Proven by: `tests/integration/lifecycle.test.ts` — "step 4: top-up 5000 credits"; `tests/e2e/financial-flows.spec.ts` — "top-up credits and verify balance"

### OP-08 Have malformed amounts refused
As an operator, I want a malformed amount refused, so that a typo cannot credit or charge the wrong figure.
- Given an active card, when a top-up carries an amount that is not a plain positive integer, then it is refused and the balance is unchanged.
- Proven by: `tests/integration/f5-strict-amounts.test.ts` — "rejects non-integer, signed, exponent, trailing-text, and unsafe-integer amounts on topup and leaves balance untouched"

### OP-09 Charge a card at the till
As an operator, I want to charge a card for an amount I enter, so that I can take payment.
- Given a card with enough balance, when I enter an amount and the card is tapped, then the card is charged.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "POS charge with sufficient balance"

### OP-10 Refund a charge
As an operator, I want to refund a charge in full or in part, so that I can undo a sale.
- Given a charge, when I refund an amount, then that amount is back on the card.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "partial refund credits proportional amount"

### OP-11 Void a mistaken charge
As an operator, I want to void a charge I entered by mistake, so that the customer's balance is restored and the mistake stays on record.
- Given a charge, when I void it, then the balance is restored and the original transaction is marked as voided.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "void transaction restores balance and marks original voided"

### OP-12 Void a charge only once
As an operator, I want a second void of the same charge refused, so that a mistake cannot be refunded twice.
- Given a charge that was already voided, when I void it again, then it is refused.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "double-void of same transaction returns error"

### OP-13 Void only till charges
As an operator, I want only till charges to be voidable, so that a withdrawal the customer made cannot be reversed from the till.
- Given a card with till charges and withdrawals, when I list what can be voided, then only the charges are listed and voiding a withdrawal is refused with 400.
- Proven by: `tests/integration/f6-void-charges-only.test.ts` — "excludes LNURL withdrawals from void listing and refuses voiding them with 400"

### OP-14 Trust the balance on a busy day
As an operator, I want balances and totals to stay exact when many operations overlap, so that I can trust the figures at the end of the day.
- Given several cards, when many charges, top-ups and callbacks run at the same time, then every card's balance is right and the reconciliation totals match exactly.
- Proven by: `tests/integration/load.test.ts` — "verifies correct balances after concurrent charges"; `tests/integration/f7-shift-summary-concurrency.test.ts` — "matches reconciliation totals exactly after N concurrent mixed HTTP operations across multiple cards"

### OP-15 Not apply an operation twice when a response is lost
As an operator, I want a lost response not to cause a second top-up or charge, so that a retry cannot double the amount.
- Given a top-up whose response was lost after the Worker committed it, when the page resubmits it, then it is applied once.
- Proven by: `tests/e2e/idempotency.spec.ts` — "top-up: dropped response after Worker commit resubmits same key and applies once"

### OP-16 Terminate, re-provision and reactivate cards in a batch
As an operator, I want to act on many cards at once, so that I can close a batch of cards or bring them back without doing each by hand.
- Given several cards, when I run a batch terminate, then they are terminated; when I then run a batch activate, then a card is active again.
- Proven by: `tests/integration/csrf.test.ts` — "cards are terminated after batch operation"; `tests/integration/csrf.test.ts` — "batch activate restores a card"

### OP-17 Never revive a spent tap by re-provisioning
As an operator, I want re-provisioning a card to leave an already-paid tap paid, so that it cannot be paid a second time.
- Given a card with a settled tap, when it is re-provisioned with its original keys, then the tap stays claimed.
- Proven by: `tests/integration/withdrawal-lifecycle.test.ts` — "batch reprovision: step 1 with the original keys re-activates version 1 and the settled tap stays claimed"

### OP-18 Stop a terminated or wiped card from withdrawing
As an operator, I want a card I terminated or wiped to be refused, so that it cannot pay after I closed it.
- Given a card that is terminated or has a wipe pending, when it is tapped or its callback arrives, then both are refused with 403 and the balance is not debited.
- Proven by: `tests/integration/withdrawal-lifecycle.test.ts` — "refuses step 1 and callback with 403 on a terminated card without debiting balance"; `tests/integration/withdrawal-lifecycle.test.ts` — "refuses step 1 and callback with 403 on a wipe_requested card without debiting balance"

### OP-19 Find any card in the registry
As an operator, I want a registry of all cards, so that I can look one up and see how it settles.
- Given cards in the registry, when I open the registry page, then the filters, the table and a Method column are shown, and the method filter narrows the list.
- Proven by: `tests/e2e/operator-ui.spec.ts` — "Card Audit Page - renders filter buttons and table area"; `tests/e2e/card-audit-method.spec.ts` — "displays Method column and filters by payment_method query param"

### OP-20 Back up a card and restore it
As an operator, I want to export a card's state and restore it into a fresh Durable Object, so that a card can be moved or recovered without losing what was already spent.
- Given a card with a tap that was paid, when its state is exported and restored into a fresh Durable Object, then the marker that stops that tap from paying again is still there.
- Proven by: `tests/integration/restore-keeps-marker.test.ts` — "exporting a paying tap with transmitted=1 and restoring into a fresh DO preserves the marker"

### OP-21 Have a bad restore refused without touching the card
As an operator, I want a restore with bad numbers refused before anything is changed, so that a corrupt backup cannot damage a card.
- Given a card with existing state, when a restore carries a financial field that is not a valid integer, then it is refused with 400 and the state is unchanged.
- Proven by: `tests/integration/f8-restore-numeric-contract.test.ts` — "rejects non-integer, text, negative, or out-of-range financial fields with 400 and leaves existing state untouched"

### OP-22 Edit the till menu
As an operator, I want to edit what the till lists, so that customers see the items I sell.
- Given a logged-in session, when I save a menu, then it is stored and the till's menu endpoint returns it.
- Proven by: `tests/integration/csrf.test.ts` — "PUT /operator/pos/menu with valid session + CSRF → 200"; `tests/integration/csrf.test.ts` — "GET /api/pos/menu → returns updated menu with both items"
- Given the menu editor page, when I add items, set their prices, remove one and save, then the till's menu endpoint returns exactly what the page saved, an item left without a name is left out, and a reload shows what was saved.
- Proven by: `tests/e2e/operator-tools.spec.ts` — "edits the menu on its page, and the till is served what the page saved"; `tests/e2e/operator-tools.spec.ts` — "an item left without a name is not saved, and the page says how many were"; `tests/e2e/operator-tools.spec.ts` — "a reload shows the page what was saved"

### OP-23 Charge with a reader that types
As an operator, I want a reader that behaves like a keyboard to work too, so that I am not tied to Web NFC.
- Given a card read by such a reader, when its text arrives in the till, then the card is charged exactly as if it had been tapped.
- Proven by: `tests/e2e/pos-keyboard-wedge.spec.ts` — "typed wedge URL charges the card exactly like a tap, in a browser without Web NFC"

### OP-24 Keep the reader ready for the next customer
As an operator, I want the reader to stay active after a tap, so that I can serve the next customer without touching the till.
- Given an active scan, when one card is read and then a second, then both readings are delivered.
- Proven by: `tests/e2e/nfc-hold.spec.ts` — "after a reading, scan stays active and a second reading is delivered a second later"

### OP-25 Identify a card and its issuer key
As an operator, I want to identify a card and which issuer key programmed it, so that I can tell cards from different sources apart.
- Given a card, when I tap it in the console, then its details are returned and its issuer key is detected.
- Proven by: `tests/e2e/identity-2fa.spec.ts` — "identify-card API returns card details"; `tests/e2e/identity-2fa.spec.ts` — "identify-issuer-key API detects card issuer"

### OP-26 Never be shown an unknown card as unprogrammed
As an operator, I want a tap that no known key can verify to be refused, so that I do not act on a card that is not ours.
- Given a tap that no key can verify, when it is used on the login page, then it is refused and is not shown as an unprogrammed card.
- Proven by: `tests/e2e/nfc-ui.spec.ts` — "/login — tap that no key can verify is refused and never shows unprogrammed card"

### OP-27 Repair the card registry after a storage fault
As an operator, I want a repair action that brings the card registry back in line with the cards, so that a failed storage write does not leave it stale.
- Given a registry entry left stale by a failed KV write, when the repair action runs, then the entry matches the card's Durable Object again.
- Proven by: `tests/fault/kv-faults.fault.ts` — "KV write failure leaves a stale card index; /operator/cards/repair restores parity with DO"

### OP-28 Wipe one card from its page
As an operator, I want to wipe one card from its page, so that a card I take out of service cannot pay while I reset it.
- Given a card that can pay, when I enter its UID on the wipe page and ask for the wipe keys, then the page shows the keys, the card is terminated and its next tap is refused.
- Proven by: `tests/e2e/operator-tools.spec.ts` — "the page answers the wipe keys for the card, and the card is terminated"; `tests/integration/operatorStories.test.ts` — "GET /wipe?uid=… with an operator session terminates the card and answers the keys that wipe it"
- Given a card that nobody provisioned and a tap discovered, when its wipe keys are asked for from the wipe page, then it is terminated as an active card is (issue #206).
- Given the same card, when I tap it on the login page, then its wipe section is offered as for an active card; when I terminate it or ask for its wipe keys there, or run a batch wipe on it, then it is stopped, or marked for wiping, as an active card is; a batch re-provision still waits for it to be terminated; and the login page's actions are in the audit export with the page they came from (a batch records `batch_wipe`, as before) (issue #208).
- Proven by: `tests/state-machine.test.ts` — the `discovered` rows for `wipe` and `terminate`; `tests/loginHandler.test.ts` — "terminate stops a card that a tap discovered, as an active one, and writes the audit log"; `tests/loginHandler.test.ts` — "request-wipe hands out the wipe keys of a card that a tap discovered, as of an active one, and writes the audit log"; `tests/cardBatchHandler.test.ts` — "wipes discovered cards, as it wipes active ones"; `tests/cardBatchHandler.test.ts` — "still skips discovered cards on reprovision, as it skips active ones"; `tests/fetchBoltCardKeys.test.ts` — "reset flow hands out the wipe keys for a card that a tap discovered and marks it for wiping, as for an active one"; `tests/wipeResetHandler.test.ts` — "writes in the audit log that it terminated the card, with the operator's shift"; `tests/integration/operatorStories.test.ts` — "a card that a tap discovered is stopped by the login page's actions as well, and the audit log says so"; `tests/integration/operatorStories.test.ts` — "a card that a tap discovered is terminated by the login page's terminate on its own, and the record names that state"; `tests/e2e/nfc-ui.spec.ts` — "/login — a card that a tap discovered is offered its wipe section, as an active card is (issue #208)" (the page's section and the request its button makes); `tests/e2e/login-tap-race.spec.ts` — "a blank tap of a card that a tap discovered is asked to confirm the wipe as an active one is, and the view names that state (issue #208)"; `tests/e2e/operator-tools.spec.ts` — "the login page's terminate stops a card that a tap discovered, as the wipe page does, and the audit export says so"
- Proven by: `tests/integration/operatorStories.test.ts` — "a card that no one provisioned and a tap discovered is terminated by the same request"; `tests/wipeResetHandler.test.ts` — "terminates a card that a tap discovered, as it terminates an active one, and returns keys"
- Given no operator session, or a card whose state carries no wipe keys, when the wipe endpoint is asked, then it redirects to the login, or refuses with 409, and the card is untouched; a UID of the wrong length is refused by the page before anything is asked.
- Proven by: `tests/integration/operatorStories.test.ts` — "without an operator session the wipe endpoint redirects to the login, and the card is untouched"; `tests/integration/operatorStories.test.ts` — "refuses with 409 a card whose state carries no wipe keys, and leaves it in that state"; `tests/e2e/operator-tools.spec.ts` — "a UID of the wrong length is refused on the page, before anything is asked of the Worker"

### OP-29 Be locked out after too many wrong PINs
As an operator, I want login attempts from one address to be stopped after a few, so that the PIN cannot simply be tried again and again.
- Given five login attempts from one address inside the window, when a sixth arrives, then it is refused with 429 whatever PIN it carries, and an attempt from another address is not held against it.
- Proven by: `tests/integration/operatorStories.test.ts` — "counts the attempts from one address: the sixth is refused with 429, right PIN or not"; `tests/integration/operatorStories.test.ts` — "does not hold another address, nor the rate limit, against it"
- Given ordinary requests from an address inside the window, when I then try to log in from it, then my five attempts are whole: the login limit counts logins, not requests, and the browser's error reports are limited separately.
- Proven by: `tests/integration/rateLimitKeys.test.ts` — "ordinary requests from an address leave its five login attempts whole"; `tests/integration/rateLimitKeys.test.ts` — "after thirty ordinary requests from an address, its error reports are still taken, thirty of them"
- **The limit counts only where `RATE_LIMITS` is bound.** The repository's deploy configuration binds none, and the limiter answers "allowed" without it (`rateLimiter.ts`): that is the owner decision OWNER-1 of `docs/engineering-campaign/SECURITY-FINDINGS.md`, not a tested guarantee of the deployment.
- Pinned by: `tests/integration/operatorStories.test.ts` — "does not count when no RATE_LIMITS binding is given (the limiter fails open; the deploy configuration decides — SECURITY-FINDINGS OWNER-1)"

### OP-30 See one card's tap statistics
As an operator, I want a page with the tap statistics of one card, so that I can see how one card has been used.
- Given a card with a history, when I open its analytics page, then the figures the page shows are the figures its data endpoint answers.
- Proven by: `tests/e2e/operator-tools.spec.ts` — "the page shows, for a card, the figures its data endpoint answers"
- Given a UID that is not a UID, when the page is asked for statistics, then the page says so and shows no figures.
- Proven by: `tests/e2e/operator-tools.spec.ts` — "a UID that is not a UID is refused on the page, with a reason"

### OP-31 Have a tap I make while the reader is not free taken the moment it is
As an operator, I want a tap I make too early to be taken as soon as the reader is free, so that I do not have to tap a third time.
- Given a reading the page refuses up front, when I tap again right after the flow fails, then that tap is taken: the refused reading used none of the reader's quiet time.
- Proven by: `tests/e2e/nfc-hold.spec.ts` — "a reading the page refuses up front does not use up the debounce window (#145)"; `tests/e2e/login-tap-race.spec.ts` — "an ignored tap leaves the debounce window as it was: the retry right after the flow fails is taken (#145)"
- Given a card confirmed as terminated, when I scan another card before the answer arrives, then the terminated view stays with the card that asked for it and does not land over the new card; and an answer that is not a JSON object is said as what it is.
- Proven by: `tests/e2e/login-tap-race.spec.ts` — "the delayed terminated view of a confirmed card does not land over a newly scanned card (#146)"; `tests/e2e/login-tap-race.spec.ts` — "the terminated view is not shown for a confirmed card whose terminate answered after a rescan (#146)"; `tests/e2e/login-tap-race.spec.ts` — "a JSON answer that is not an object on a confirmed wipe is said as what it is (#146)"

## Auditor / accountant

### AU-01 Reconcile the day's figures
As an accountant, I want the day's top-ups, charges, refunds and voids totalled, so that I can match them against the till.
- Given a day of operations, when I open the reconciliation data and page, then the transaction totals are there.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "reconciliation API returns transaction data after financial operations"; `tests/e2e/user-stories.spec.ts` — "US16: Reconciliation dashboard shows transaction totals"
- Given shift records that are listed but cannot be read, when I open the reconciliation page, then it says how many and that the totals are incomplete; and when none could be read, then the data is refused instead of showing zero totals.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "reconciliation page says how many shift records could not be read, and warns only when there are some"; `tests/reconciliationHandler.test.ts` — "answers 500 when the shift records are listed but none can be read"; `tests/shiftSummary.test.ts` — "throws, and says it once, when every listed record cannot be read"; `tests/shiftSummary.test.ts` — "counts the records it could not read, says them once, and totals the rest"; `tests/shiftSummary.test.ts` — "follows a page that lists nothing while the store says there is more, and totals the records behind it"

### AU-02 Read a shift handover report
As an accountant, I want a report per shift, so that each handover can be checked against what was counted.
- Given shifts with recorded operations, when I open the shift report, then it lists each shift's top-ups, charges, refunds, voids and balance, the page says it covers all shifts, and its totals cards show the same figures as the reconciliation data.
- Given the id of a shift, when I open the report for that shift, then it shows that shift's row and totals only and names the shift; an id that matches no shift, or a blank one, is refused with 404 and a reason, never an empty report.
- Given the report is open, when I press "Print / Save PDF", then the page asks the browser to print and reports no content-security-policy violation.
- Proven by: `tests/integration/audit-and-shift-reports.test.ts` — "renders HTML shift report with venue totals matching reconciliation data"; `tests/integration/audit-and-shift-reports.test.ts` — "filters the shift report to a requested ?shift= id and returns 404 with a reason for an unknown shift"; `tests/reportsHandler.test.ts` — "returns 404 with a reason when ?shift= names a shift that does not exist"; `tests/reportsHandler.test.ts` — "renders only the requested shift's row and totals when ?shift= exists"; `tests/e2e/shift-report.spec.ts` — "totals cards show the venue totals of /operator/reconciliation/data after recorded operations"; `tests/e2e/shift-report.spec.ts` — "?shift= renders one shift's row and totals, and an unknown shift answers 404"; `tests/e2e/shift-report.spec.ts` — "clicking Print / Save PDF calls window.print with no CSP violation"
- Given shift records that are listed but cannot be read, when I open the shift report, for all shifts or for one shift, then the page says how many and that the totals are incomplete; and when none could be read, then the report is refused, never "Shift not found" or zero totals.
- Proven by: `tests/reportsHandler.test.ts` — "says how many shift records could not be read, for all shifts and for one named shift"; `tests/reportsHandler.test.ts` — "answers 500, for all shifts and for one named shift, when the records are listed but none can be read"; `tests/shiftSummary.test.ts` — "one shift's report counts its own records that could not be read, and keeps the shift"

### AU-03 Download the audit trail as JSON
As an auditor, I want the audit trail as JSON, so that I can process it with my own tools.
- Given recorded operations on a card, when I export without a limit, then the download is an object whose `events` hold every operation with its action, the card, the shift, the amount and the details, newest first, however many pages of the store it takes to read them.
- Given a limit, when I export, then the newest operations up to that limit are there. A limit that is not a positive whole number is refused with 400 and a reason.
- Given the export cannot be completed, when the store fails or the export reaches its bound of 20 pages or 25 seconds, then the answer says so: a failed read is 500 with a reason, and a cut export carries the header `X-Audit-Export-Truncated: true` with a reason header next to it. The file says it as well: the JSON download's `truncated`, `reason` and `pages`, and a last line in the CSV, `# truncated: <reason> after <N> pages; the oldest events are not in this file`. A cut download holds the newest events and lacks the oldest.
- Proven by: `tests/integration/audit-and-shift-reports.test.ts` — "a download that is cut says so in the file, on the store the route reads (issue #216)"; `tests/integration/audit-and-shift-reports.test.ts` — "exports a card's recorded financial actions as JSON without a limit"; `tests/integration/audit-and-shift-reports.test.ts` — "exports all audit events across multiple KV pages newest first without a limit, even when insertion order differs from key order"; `tests/integration/audit-and-shift-reports.test.ts` — "rejects invalid limit parameters on audit export with 400"; `tests/reportsHandler.test.ts` — "returns 500 with a reason when KV list throws"; `tests/reportsHandler.test.ts` — "returns 500 with a reason when KV get throws"; `tests/reportsHandler.test.ts` — "never passes limit > 1000 to KV list and bounds pages with truncation headers"; `tests/reportsHandler.test.ts` — "stops and flags truncation when the time budget is exceeded (JSON and CSV)"; `tests/reportsHandler.test.ts` — "deduplicates keys repeated across pages and skips null or corrupt values without failing"
- Given a download cut at its bound, when I export, then the file holds the newest events and lacks the oldest: the read goes back from the export's clock one range at a time, reads a range's keys newest first, and can stop inside a range, keeping its newest keys. An event recorded after the export started is not in the download. A bound that ends the read before one range is answered is 500 with a reason, not an empty file that says it is cut, and a listing that says there is more and gives no cursor is a failed export too.
- Proven by: `tests/reportsHandler.test.ts` — "a cut leaves out the oldest events: the file holds the newest, and says which end is missing (issue #216)"; `tests/reportsHandler.test.ts` — "the budget ending inside a page is a cut too: the line counts the page, and the file holds the newest of what it read (issue #216)"; `tests/reportsHandler.test.ts` — "an event recorded after the export's clock is not in the download, and the download is whole (issue #216)"; `tests/reportsHandler.test.ts` — "a store that ends exactly at the page bound is whole: no cut is declared (issue #216)"; `tests/reportsHandler.test.ts` — "answers 500, not a download that says it is cut, when a bound ends the export before one event is read"; `tests/reportsHandler.test.ts` — "a listing that says there is more and gives no cursor is a failed export, not a whole one (issue #216)"; `tests/newestKeyPager.test.ts` — "on three hundred stores of random shape, answers every key once, the newest range first, and stops where it is told"
- Given audit events that are listed but cannot be read, when I export, then the answer says in `X-Audit-Export-Unread` how many they are and the log names them once; and when none could be read, then the export is refused instead of handing over an empty file.
- Proven by: `tests/reportsHandler.test.ts` — "says the entries it could not read in one line, with the counts"; `tests/reportsHandler.test.ts` — "answers 500 when the audit events are listed but none can be read"

### AU-04 Download the audit trail as a spreadsheet
As an auditor, I want the audit trail as CSV, so that I can open it in a spreadsheet.
- Given recorded operations on a card, when I export as CSV, then the file has the columns timestamp, iso_time, action, uid, operator_shift, amount and details, and each operation is a row.
- Given a download cut at its bound, when I export as CSV, then the last line of the file says the reason, the pages read, and that the oldest events are not in the file.
- Proven by: `tests/integration/audit-and-shift-reports.test.ts` — "a download that is cut says so in the file, on the store the route reads (issue #216)"; `tests/reportsHandler.test.ts` — "a download cut by the page limit says it in both files: the reason, the pages, and the end that is missing (issue #216)"; `tests/integration/audit-and-shift-reports.test.ts` — "exports a card's recorded financial actions as CSV with the expected columns"; `tests/reportsHandler.test.ts` — "stops and flags truncation when the time budget is exceeded (JSON and CSV)"; `tests/reportsHandler.test.ts` — "a cut CSV with a limit keeps its line, and the line counts pages, not rows (issue #216)"; `tests/reportsHandler.test.ts` — "a cut whose pages hold entries the store did not answer keeps its line, and the unread are counted as before (issue #216)"

### AU-05 Keep the reports closed to people without a session
As an auditor, I want the audit export and the shift report refused without an operator session, so that the figures are not public.
- Given no operator session, when I open the audit export or the shift report, then I am sent to the operator login.
- Proven by: `tests/integration/audit-and-shift-reports.test.ts` — "redirects unauthenticated requests to /operator/login" (in "GET /operator/audit/export"); `tests/integration/audit-and-shift-reports.test.ts` — "redirects unauthenticated requests to /operator/login" (in "GET /operator/shift/report")

### AU-06 Have audit entries kept and listed newest first
As an auditor, I want audit entries kept for a set period and listed newest first, so that I can find a recent action quickly.
- Given recorded audit events, when they are listed, then the newest comes first and each entry was written with a 90-day retention period.
- Proven by: `tests/auditLog.test.ts` — "returns sorted audit events (newest first)"; `tests/auditLog.test.ts` — "sets TTL on audit entries"

### AU-07 See that a charge was voided
As an auditor, I want a voided charge to stay out of the list of charges that can still be voided, so that it is clear it has been dealt with.
- Given a voided charge and one that is not voided, when I list the charges that can be voided, then only the unvoided one is listed.
- Proven by: `tests/e2e/financial-flows.spec.ts` — "void transactions list only shows unvoided charges"

### AU-08 Check system health and where the balance sits
As an auditor, I want a health page with status, latency, activity and the largest balances, so that I can see whether something looks wrong.
- Given a running service, when I open the health page, then what it shows agrees with its data endpoints.
- Proven by: `tests/e2e/health-dashboard.spec.ts` — "renders status, latency, activity, and top balances consistent with the API"
- Given more cards than one page of the card index holds, when I open the health page, then it counts them all; and when a card cannot be read, then it says how many.
- Proven by: `tests/e2e/health-dashboard.spec.ts` — "adds the pages up and says how many cards could not be read"
- Given a figure that could not be read, when I open the health page, then it is shown as unread with a note, never as zero; and when nothing was counted, then nothing is shown as counted.
- Proven by: `tests/e2e/health-dashboard.spec.ts` — "shows the financial figures as unread when they could not be read"; `tests/e2e/health-dashboard.spec.ts` — "shows nothing as counted when the first page could not be read"
- Given a health page left open, when five minutes have passed since it counted the cards, then it counts them again and says when it last counted them.
- Proven by: `tests/e2e/health-dashboard.spec.ts` — "counts the cards again after five minutes, and says when it counted them"; `tests/e2e/health-dashboard.spec.ts` — "counts once when several refreshes arrive while a count is running"
- Given a count that fails half way, when the next count gets nothing, then nothing is shown as counted and no earlier count is named for it.
- Proven by: `tests/e2e/health-dashboard.spec.ts` — "shows dashes, not a half count, once a count has failed half way"
- Given audit entries that are listed but none can be read, when the health data is asked for, then the recent events are absent, not an empty history, and the cause is written to the log once.
- Proven by: `tests/healthHandler.test.ts` — "keeps answering, with the recent events absent, when the audit records are listed but none can be read"; `tests/healthHandler.test.ts` — "keeps answering, with the recent events absent, when the audit listing goes on through empty pages"
- Given shift records that are listed but cannot be read, when the health data is asked for, then the financial figures are absent, not the totals of the records that were read and not zero; and absent as well when the shift-record listing stopped at its page bound.
- Proven by: `tests/healthHandler.test.ts` — "keeps answering, with the financial totals absent, when the shift records are listed but none can be read"; `tests/healthHandler.test.ts` — "keeps answering, with the financial totals absent, when some shift records cannot be read"; `tests/healthHandler.test.ts` — "keeps answering, with the financial totals absent, when the shift-record listing stopped at its page bound"
- Given more audit events than the page shows, when the health data is asked for, then the recent activity is the newest events, newest first, whatever their dates, and not the oldest surviving ones (issue #203).
- Proven by: `tests/healthHandler.test.ts` — "shows the ten newest audit events, newest first, whatever their dates"; `tests/auditNewest.test.ts` — "on three hundred stores of random shape, answers exactly the newest keys, within the budget"; `tests/auditNewest.test.ts` — "finds them in a burst that lies in the middle of its range, where walking from either end is long"
- Given a store that hides a page only in its widest listing, when the health data is asked for, then the recent activity is the newest events all the same.
- Given fewer events than the page shows, when that page is asked for again, then a page that shows events now answers as before, and one that stays empty leaves the recent activity unread, as before (issue #214).
- Proven by: `tests/auditNewest.test.ts` — "answers the newest events when only the whole prefix hides"; `tests/auditNewest.test.ts` — "refuses, as before, when the whole prefix hides and fewer events than are wanted exist"; `tests/auditNewest.test.ts` — "on three hundred stores whose whole prefix hides, answers exactly the newest keys"; `tests/auditNewest.test.ts` — "still stops at a hidden range it walks back into, after a wide one was passed"; `tests/auditNewest.test.ts` — "hides behind a whole prefix that stays empty until the ranges read hold as many keys as are wanted"; `tests/auditNewest.test.ts` — "answers a small store whose whole-prefix listing showed an empty page once, as before"; `tests/auditNewest.test.ts` — "asks again for each wide page that showed nothing, when fewer keys than are wanted were found"

### AU-09 Keep the health data closed
As an auditor, I want the health data refused without a session, so that card balances are not public.
- Given no operator session, when I call the health data endpoint or the card figures endpoint, then it is refused.
- Proven by: `tests/e2e/health-dashboard.spec.ts` — "unauthenticated /operator/health/data is rejected"; `tests/e2e/health-dashboard.spec.ts` — "unauthenticated /operator/health/cards is rejected"

## Integrator

### IN-01 Provision cards from a pull-payment service
As an integrator, I want to provision a card from a pull payment, so that my issuing service can create cards.
- Given a pull payment, when I call the pull-payments API for a card, then the card is provisioned.
- Proven by: `tests/integration/lifecycle.test.ts` — "step 1: provision card via pull-payments API"

### IN-02 Program a card that pays through LNURL-pay
As an integrator, I want to program a card as a till card, so that it pays invoices rather than withdrawing.
- Given a card configured for LNURL-pay, when it is programmed, then it is set up as a till card.
- Proven by: `tests/fetchBoltCardKeys.test.ts` — "programs a POS card with lnurlpay"

### IN-03 Retrieve a card's keys
As an integrator, I want to fetch a card's keys, so that I can write them to a card with my own tool.
- Given a card's UID, when I call the key endpoint, then the keys are returned, with or without authentication.
- Proven by: `tests/integration/adversarial.test.ts` — "allows public key retrieval (Bolt Card Writer compat)"; `tests/integration/adversarial.test.ts` — "allows authenticated key retrieval with 200"

### IN-04 Choose the key format
As an integrator, I want the keys in the Bolt Card format or as keysets, so that they fit my writer or my own tooling.
- Given a card's UID, when I ask for the Bolt Card format, then that format is returned; when I ask without a format, then an array of keysets is returned.
- Proven by: `tests/getKeysHandler.test.ts` — "valid uid with format=boltcard returns boltcard response"; `tests/getKeysHandler.test.ts` — "valid uid without format returns keysets array"

### IN-05 Get the same keys every time
As an integrator, I want a card's keys to be the same each time they are derived, so that I can reproduce them.
- Given a card and an issuer key, when the keys are derived again, then they are identical.
- Proven by: `tests/keygenerator.test.ts` — "Generate deterministic keys for known UID"; `tests/bulkWipe.test.ts` — "deterministic: same uid+key produces same K0-K4"

### IN-06 Get wipe data for a card
As an integrator, I want wipe data for a card, so that I can reset it before it is programmed again.
- Given a card's UID and keys, when I request its wipe data, then the wipe material and a reset link are returned.
- Proven by: `tests/bulkWipe.test.ts` — "valid request returns 200 with uid, boltcard_response, wipe_json, reset_deeplink"

### IN-07 Serve a till card's payment request
As an integrator, I want a till card to return a payment request, so that a wallet can pay the invoice.
- Given a card configured for LNURL-pay, when it is tapped, then a pay request is returned.
- Proven by: `tests/lnurlPay.test.ts` — "returns payRequest JSON for lnurlpay card"

### IN-08 Have payment backends fail safely
As an integrator, I want a payment backend that hangs, fails or garbles its answer to produce a clean error, so that my side never sees raw upstream details or waits forever.
- Given a proxy, Cashu or LNURL-pay backend that hangs or fails, when the Worker calls it, then the call is cut off after the timeout and a sanitized error is returned.
- Proven by: `tests/adapters/proxy.contract.test.ts` — "network_error: fetch TypeError maps to 500 Internal error without leaking upstream details"; `tests/adapters/cashu.timeout.test.ts` — "aborts a hanging Cashu balance check after FETCH_TIMEOUT_MS and returns 502"; `tests/adapters/lnurlpay.contract.test.ts` — "characterization: every callback-step failure behaviour collapses to sanitized 500 Internal error"

### IN-09 Route a Cashu card to its own backend
As an integrator, I want a Cashu card's tap passed to the Cashu backend configured for it, so that the Cashu mint settles it.
- Given a card configured for Cashu, when it is tapped, then the tap is passed to the configured backend.
- Proven by: `tests/integration/cashuRouting.test.ts` — "proxies a healthy Cashu card tap (real router -> handler -> fake upstream) to cashu.backend_url"

### IN-10 Keep a Cashu card off the till's books
As an integrator, I want a Cashu card refused by operator top-up, charge and refund, so that nobody keeps a second, wrong ledger for it.
- Given a card configured for Cashu, when an operator top-up, charge or refund is attempted, then each is refused with 400 and the card has no balance on this Worker.
- Proven by: `tests/fault/external-faults.fault.ts` — "Cashu balance-check adapter faults (network_error, malformed_body, insufficient_funds, delayed) keep zero DO ledger"

### IN-11 Check that the service is up
As an integrator, I want a status endpoint, so that my monitoring can tell whether the service answers.
- Given a running service, when I call the status endpoint, then it answers 200.
- Proven by: `tests/integration/nfc-flow.test.ts` — "GET /status returns 200"

### IN-12 Have responses carry restrictive security headers
As an integrator, I want pages served with a content security policy and anti-framing headers, so that I can embed or link to them without weakening my own posture.
- Given a page served by the Worker, when it is loaded, then a Content-Security-Policy and X-Frame-Options header are present.
- Proven by: `tests/securityHeaders.test.ts` — "sets Content-Security-Policy"; `tests/securityHeaders.test.ts` — "sets X-Frame-Options on HTML responses"

### IN-13 Pin the accepted host
As an integrator, I want to restrict which host may serve card requests, so that a misconfigured domain cannot be used to read taps.
- Given the host allow-list configured, when a card request arrives with another Host, then it is refused with 400.
- Proven by: `tests/hostPinning.test.ts` — "ALLOWED_HOSTS set: mismatched host → 400"; `tests/integration/operatorStories.test.ts` — "with ALLOWED_HOSTS set, a card request under another host is refused with 400"
- Given the host allow-list configured, when a card request arrives under a listed host, then it is served; with the allow-list unset, a request under any host is served.
- Proven by: `tests/integration/operatorStories.test.ts` — "with ALLOWED_HOSTS set, a card request under a listed host is served"; `tests/integration/operatorStories.test.ts` — "with ALLOWED_HOSTS unset, a card request under any host is served (the open default)"

### IN-14 Find the credential issuer's identifier
As an integrator, I want the issuer's `did:key`, so that my verifier can check credentials without contacting the service.
- Given the service, when I call the issuer endpoint, then a `did:key` is returned.
- Proven by: `tests/e2e/credential-flows.spec.ts` — "issuer endpoint returns did:key"

### IN-15 Have a damaged tap refused cleanly
As an integrator, I want a tap with a malformed parameter refused with a plain 403, so that my client can handle it.
- Given a tap with a `c` parameter of the wrong length, when it is used on the card info endpoint, then the answer is 403 CMAC validation failed and no internal error is raised.
- Proven by: `tests/conformance/sunNegatives.test.ts` — "GET /card/info answers 403 CMAC validation failed (no throw) for a wrong-length even-hex c, active and keys_delivered"

### IN-16 Restore a card without letting the file override protected settings
As an integrator, I want a restore that carries reserved settings refused, so that a backup cannot change a card's keys or payment method.
- Given a restore whose card configuration contains reserved keys, when it is applied, then it is refused with 400 and the reserved keys are named.
- Proven by: `tests/integration/restore-contract.test.ts` — "reserved keys planted in card_config.config_json surface as 400 with the DO error + reserved_keys"

### IN-17 Get the script and the stylesheet of the build whose page I loaded
As an integrator linking to the service, I want a page to name its scripts and its stylesheet under addresses that change with their content, so that a browser never keeps a year-old copy after a deploy.
- Given a script or the stylesheet asked for under the address that carries its own hash, when it is served, then it is immutable for a year and carries that hash as its ETag; under a bare address or another version the same bytes are asked for again on every load.
- Proven by: `tests/staticScriptCachePolicy.test.ts` — "GET and HEAD serve the versioned address immutable and every other form for revalidation"; `tests/stylesheetCachePolicy.test.ts` — "GET and HEAD serve the versioned address immutable and every other form for revalidation"; `tests/stylesheetCachePolicy.test.ts` — "names the stylesheet, on every page that carries it, under the address that carries its hash"; `tests/e2e/script-versioning.spec.ts` — "the stylesheet a page loads carries the hash of the bytes the Worker serves under it, and no other address is immutable (issue #197)"
- Given a page, when it is written, then no script's address in it is built by hand, wherever in the Worker that page is written.
- Proven by: `tests/staticScriptAddressing.test.ts` — "no source that can produce a page spells a script's address, and none but the helper reads a script's key itself"; `tests/staticScriptAddressing.test.ts` — "the audit reads every source of the list, and refuses a hand-built address wherever it is written (issue #196)"

## Stories without a test

Ordered by risk. Five of the seven once listed here are proven now: the wipe of one card (OP-28, which
found issue #206), the lock-out after too many wrong PINs (OP-29), the menu editor in a browser (OP-22), a
card's tap statistics (OP-30) and the host pinning through the real router (IN-13). What remains:

1. **A refund as cash out (owner decision).** *As an accountant, I want a refund to leave the till, so that the cash count matches.* Today a refund credits the card while the reports count it as cash out (see the posture note). This is not a missing test so much as a decision that has not been taken; until it is, no test can state the wanted behaviour.
2. **Use a physical card.** 11 tests in the hardware browser specs need a USB card reader and skip without one. The stories those would prove are not proven in the routine gate.

## Defects found while writing this document

This document was first written with the Worker source unchanged, and three defects were pinned by tests that
passed only because they described them. They are issue #154. On this branch they are fixed: each story now
states the wanted behaviour and cites the test that fails if the defect returns (AU-03 for the export, AU-02 for
the shift report and its print button). Their browser tests ran in the gate's browser run, together with the rest
of the browser suite. What each defect was:

### E2-D1 The default audit export was empty (now AU-03)
- **What happened.** `GET /operator/audit/export` without a `limit` answered 200 with an empty export. The same was true for any `limit` above 1000.
- **Why.** The handler defaulted to 5000 and accepted up to 10000 (`handlers/reportsHandler.ts`). The KV `list()` call accepts at most 1000 keys per page and refuses the rest with `400 Invalid key_count_limit`. The helper caught that error, logged a warning and returned no events. The KV limit is the same in production: the Cloudflare documentation for `list()` says the default of 1,000 keys "is the maximum". That was not observed on production; it was read from <https://developers.cloudflare.com/kv/api/list-keys/>.
- **Second part.** With a valid limit, the handler returned one page and did not follow the cursor. A KV list comes back oldest first, so once there were more events than the page, the newest were left out and nothing in the response said so.
- **Why it mattered.** An auditor who downloaded with the default settings got an empty file that looked like "nothing happened". The stored audit entries were not lost; only the export was affected.
- **What changed.** The export read the store in pages of 1000 and followed the cursor to the end, with or without a limit; since pull request #244 it reads newest first (AU-03). A failed read is 500 with a reason. The work is bounded at 20 pages or 25 seconds, and a cut export says so in its headers.

### E2-D2 The shift report ignored `?shift=` (now AU-02)
- **What happened.** `/operator/shift/report?shift=<id>` rendered exactly the same page as the report without the parameter: every shift's row and the totals over all shifts.
- **Why.** `handleShiftReportPage` read the shift id and fetched that shift's summary (`handlers/reportsHandler.ts`), then never used it. The page was built from the list of all shifts.
- **Why it mattered.** Nobody could produce a report for one shift, and the page did not say it covered every shift. The figures themselves were right as totals over all shifts.
- **What changed.** A shift id gives that shift's row and totals; an unknown or blank id is 404 with a reason; without the parameter the page says it covers all shifts.

### E2-D3 The shift report's print button could not work (now AU-02)
- **What happened.** The page's only button carried `onclick="window.print()"`. The response also sends `Content-Security-Policy: ... script-src 'self' ...` with no allowance for inline script, so a browser applying that policy did not run the handler.
- **Why it was there.** This page is hand-written HTML and does not use the shared page template, so it skipped the rule that browser scripts live in static files.
- **What changed.** The button is wired by `static/js/shift-report.js`. A browser test clicks it and asserts that the page called `window.print` and reported no content-security-policy violation.
- **The same defect on two sibling pages.** `GET /nfc-uid` (`routes/public.ts`) carried an inline script block and an inline `onclick`, so the whole of that page's script was blocked. `GET /test-error` (`handlers/testErrorHandler.ts`) had four inline handlers and an inline script block, so none of its buttons worked. Both pages now load their behaviour from files in `static/js/` (`nfc-uid.js` and `test-error.js`), and `/test-error` uses the Worker's own stylesheet in place of a third-party script from a CDN that the same policy refuses. The lint that keeps browser scripts in static files (`scripts/check-innerhtml.js`) now also refuses inline `on...=` attributes and inline script blocks in `handlers/`, `routes/` and `templates/`. One inline script block remains, on `GET /sw-clear`; the lint lists it as allowed and fails if another appears.
- **Evidence.** `tests/e2e/shift-report.spec.ts` — "clicking Print / Save PDF calls window.print with no CSP violation"; `tests/e2e/inline-script-pages.spec.ts` — "START SCAN reports that Web NFC is unavailable when the browser has no NDEFReader, with no CSP violation"; `tests/e2e/inline-script-pages.spec.ts` — "START SCAN reads a UID from an NDEF tag, shows it without separators, and reports a failed read"; `tests/e2e/inline-script-pages.spec.ts` — "the buttons drive the error pipeline from a static script: every step is logged and reported, no CSP violation"; `tests/checkInlineScripts.test.ts` — "passes: every page script is a static file and every remaining inline block is listed in the baseline"

## New tests in this unit

Before this document was first written no test sent a request to the audit export or the shift report.
`tests/integration/audit-and-shift-reports.test.ts` holds nine such tests. The three that described defects E2-D1
to E2-D3 were replaced by tests of the wanted behaviour when the defects were fixed (issue #154), and the
venue-totals test now asserts on the totals cards themselves; the rest are as first written. They use card UIDs
that begin `04B5`, the prefix this workstream was assigned for synthetic cards.

The fix for issue #154 also adds `tests/reportsHandler.test.ts` (the export's error handling and bounds, and the
shift filter, against a double for KV), `tests/e2e/shift-report.spec.ts` (the shift report in a browser),
`tests/e2e/inline-script-pages.spec.ts` (the two sibling pages in a browser), `tests/checkInlineScripts.test.ts`
(the lint that refuses inline scripts in rendered pages) and `tests/userStoriesCitations.test.ts` (the citation
checker of this document).

## Stories proven on 2026-12-15

The list above of stories without a test lost five of its seven entries. `tests/integration/operatorStories.test.ts`
runs the wipe of one card, the login lock-out and the host pinning through the real router with the real Durable
Object; it hands the Worker the `RATE_LIMITS` and `ALLOWED_HOSTS` bindings per request, because the tier's
configuration declares neither (as the repository's deploy configuration does not). `tests/e2e/operator-tools.spec.ts`
(browser, listed in `testMatch`) edits the menu on its page, reads a card's statistics page against its data
endpoint, and wipes a card from the wipe page. Each of the three integration stories was checked against a defect
injection of its own, each caught; the pull request lists them. Writing the browser case for the wipe found issue
#206: a card that a tap discovered was handed its wipe keys and left able to withdraw.

## Verifying the citations

Count the stories and those that carry a citation, from the repository root:

```sh
grep -cE '^### (CH|OP|AU|IN)-[0-9]+ ' docs/USER-STORIES.md   # stories
grep -c '^- Proven by:' docs/USER-STORIES.md                   # stories with a citation
```

Check every citation in the document, in a *Proven by* line or in prose, with the unit test that is the checker:

```sh
npx vitest run --maxWorkers=2 tests/userStoriesCitations.test.ts
```

It fails on a cited file that does not exist, a test that is not declared under exactly the cited title, a
browser spec that is not in the `testMatch` list of `playwright.config.ts` (a spec missing there never runs), and
a cited `describe` block that does not exist. It is part of the unit tier, so a renamed test title fails `npm test`.

Run one cited file on its own, so that its result is not mixed with other files. The routine gate runs the browser suite whole:

```sh
npx vitest run --maxWorkers=2 --reporter=verbose tests/auditLog.test.ts
npx vitest run --config vitest.integration.config.js --maxWorkers=2 --reporter=verbose tests/integration/audit-and-shift-reports.test.ts
npx vitest run --config tests/fault/vitest.fault.config.js --maxWorkers=2 tests/fault/kv-faults.fault.ts
npm run test:e2e:local
npm run test:e2e:local -- tests/e2e/shift-report.spec.ts
```

Evidence beyond single tests is described in `docs/engineering-campaign/TEST-MATRIX.md`: the
fault suite under `FAULT_STRICT=1`, the model-based ledger comparison, and the cryptography checked
against outside vectors.
