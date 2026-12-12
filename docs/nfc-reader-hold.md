# Browser NFC Reader Hold

**Operator rule:** Keep the page in the foreground while cards are being presented.

## How it works

All card-reading pages share one Web NFC reader hold implemented in `static/js/nfc.js` (`window.BoltcardNfc`). No other script under `static/js/` constructs an `NDEFReader` (enforced by `tests/nfcHoldSource.test.ts`).

- **Acquire once, keep held:** After the first `NDEFReader.scan()` succeeds, the scan is not aborted after a reading. Subsequent taps are delivered immediately without releasing the reader back to the operating system.
- **Armed vs. held (safety gates):** Pages that intentionally process one tap per action — POS charge (`pos.js`), top-up (`topup.js`), refund (`refund.js`), void (`void.js`), card activation (`activate.js`), wipe (`wipe.js`, `bulk-wipe.js`), card dashboard (`card-dashboard.js`), identity (`identity.js`), login (`login.js`), and 2FA (`two-factor.js`) — disarm their own callback (`continuous: false` or `scanner.stop()`) after a reading. The underlying NFC reader remains held so Android does not hand an accidental second tap to another app, while the disarmed page ignores readings until its action is re-armed.
- **Visibility & focus:** When the page becomes `hidden` (or on `pagehide` / `beforeunload`), the scan stops cleanly (`released`). When the page returns to `visible` or regains `focus`, the hold re-arms automatically. If the browser requires a fresh user gesture to resume (`NotAllowedError` on resume), the status bar displays `NFC: lost — tap to resume` so the operator can tap it to re-acquire.
- **Errors & refusal:** Transient read or scan errors re-arm with bounded exponential back-off (200 ms up to 5 s, max 6 retries). A permission refusal (`NotAllowedError` on initial acquire) transitions to `refused` and does not retry in a loop.
- **Status bar & manual release:** Every page displays `#nfc-hold-bar` with the current state (`held`, `released`, `unavailable`, `refused`, `lost`) and a `Hold off` / `Hold on` button to release the reader on demand.

## What a web page can and cannot guarantee

**Can guarantee:**
- While the page is open, visible, and holding the reader (`NFC: held`), NFC taps stay inside the page instead of falling through to Android's URL/scheme dispatcher between actions.

**Cannot guarantee:**
- The hold only lasts while the page is in the foreground (`visibilityState === "visible"`).
- Android can still dispatch a tag to another application (such as Wallet of Satoshi) when:
  - the phone screen is locked,
  - the browser is in the background or another app is in front,
  - the user has configured Android's **"Always open"** default handler for that URL or `lnurlw:` scheme, or
  - the browser revokes Web NFC on backgrounding and requires a user gesture (`tap to resume`) when returning to the foreground.
