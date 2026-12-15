# Browser NFC Reader Hold

**Operator rule:** Keep the page in the foreground while cards are being presented.

## How it works

All card-reading pages share one Web NFC reader hold implemented in `static/js/nfc.js` (`window.BoltcardNfc`). No other script under `static/js/` constructs an `NDEFReader` (enforced by `tests/nfcHoldSource.test.ts`).

- **Acquire once, keep held:** After `NDEFReader.scan()` succeeds, the scan is never aborted after a reading. Subsequent taps are delivered immediately without releasing Android NFC reader mode back to the operating system.
- **Reading errors keep the scan:** When `onreadingerror` fires (for example, a card pulled away too quickly, which Android reports as `TagLostException` / `IO_ERROR`), the error is forwarded to armed subscribers and the scan is left untouched — no abort, no back-off timer, and no retry counter. Chrome keeps the watch and Android reader mode active across reading errors, so the next tap arrives with zero gap.
- **Visibility and focus (Chrome suspends and resumes on its own):** When the page becomes `hidden`, the hold does **not** abort the scan; it reports `NFC: held, page hidden` (`data-nfc-hold-state="held"`) while Chrome itself suspends Android reader mode and retains the watch. When the page becomes `visible` again (or regains `focus`), the hold does nothing while the scan is alive and updates the label back to `NFC: held` as Chrome resumes reader mode with no new `scan()` call and no new permission prompt.
- **Before the first user gesture (`idle`):** On a fresh origin where the NFC permission is still `prompt`, Chrome refuses `scan()` outside a user gesture with the same `NotAllowedError` ("NFC permission request denied.") used for a real denial. When `scan()` rejects with `NotAllowedError` and `navigator.permissions.query({ name: 'nfc' })` is not `denied`, the hold enters `idle` (`NFC: tap the page to start`) and registers one document-level listener for activation-triggering input events (`keydown` except `Escape`, `mousedown`, mouse `pointerdown`, non-mouse `pointerup`, and `touchend` — a finger's `pointerdown` is ignored). The first tap anywhere on the page starts the hold synchronously inside that activation. A real denial (`permission === 'denied'`) enters `refused` and does not retry.
- **Only manual release aborts a live scan:** Clicking `Hold off` (`BoltcardNfc.setHoldEnabled(false)`) is the only path that aborts an active scan. Clicking `Hold on` starts a fresh scan inside that button gesture. `pagehide` and `beforeunload` abort listeners are intentionally omitted (see Chromium source facts below).
- **Armed vs. held (safety gates):** Pages that intentionally process one tap per action — POS charge (`pos.js`), top-up (`topup.js`), refund (`refund.js`), void (`void.js`), card activation (`activate.js`), wipe (`wipe.js`, `bulk-wipe.js`), card dashboard (`card-dashboard.js`), identity (`identity.js`), and 2FA (`two-factor.js`) — create a one-shot scanner (`continuous: false`) that disarms its own callback after a reading. The login page (`login.js`) follows a different rule (`continuous: true`, `debounceMs: 3000`): it stays armed until a validation succeeds (calling `scanner.stop()` only on success); a failed validation keeps it armed ("Tap card to retry"). The page runs one card flow at a time (issue #140, verified by `tests/e2e/login-tap-race.spec.ts`): a tap that arrives while a validation, or the wipe confirmation it triggered, is still running is ignored (the status line says so), so two answers can never race over the shared card state and a wipe cannot be confirmed twice. An ignored tap leaves the scanner's 3 s debounce window as it was: the page passes `accept`, which `createNfcScanner` asks before the window, so the retry that follows the failure counts from the last tap the page took and is not dropped in silence (issue #145). A card without an NDEF record is read by its serial number there, and is no longer reported as a failed URL extraction. The terminated view that the page shows 1.5 s after the operator confirms a wiped card is retired by a rescan or by another card's tap, so it cannot land over the next card (issue #146). A flow that has run for 30 seconds or more counts as hung: the next tap supersedes it, whatever that tap is, and its late answer is dropped. While the wipe confirmation's request is in flight the page shows no view and the scanner stays disarmed, as before this rule, so a second tap reaches the page there only after the scanner is re-armed. In all cases, the underlying NFC reader remains held so Android does not hand an accidental second tap to another app, while a disarmed page ignores readings until its action is re-armed.
- **Transient scan-start failures:** Only a non-permission failure of `ndef.scan()` itself (for example `NetworkError` / `NotReadableError` while acquiring) retries with bounded exponential back-off (200 ms up to 5 s, max 6 retries, showing `NFC: lost (Retrying…)` and then `NFC: lost — tap to resume` if all retries fail). If a transient start failure occurs while the page is hidden, no retry timer is scheduled while hidden; the hold enters `lost` with the error message (`NFC: lost (<error>)`) and resumes automatically without a tap when the page becomes `visible` or regains `focus`. This path is not used for `onreadingerror` or normal visibility changes.

## Hold states and status bar text

Every page renders `#nfc-hold-bar` with `data-nfc-hold-state` and `#nfc-hold-status` matching this table (verified against `tests/e2e/nfc-hold.spec.ts` and `tests/nfcHoldSource.test.ts`):

| State (`data-nfc-hold-state`) | Reason | Status bar text (`#nfc-hold-status`) | Meaning |
|---|---|---|---|
| `held` | *(empty)* | `NFC: held` | Scan active, page visible, reader mode held by Chrome |
| `held` | `page hidden` | `NFC: held, page hidden` | Scan kept while page is hidden; Chrome suspends reader mode and resumes automatically on return |
| `idle` | *(empty)* | `NFC: tap the page to start` | Permission is `prompt` and no gesture has occurred yet; first tap anywhere on the page starts the hold |
| `released` | *(empty)* | `NFC: released` | Initial server-rendered state before the script acquires |
| `released` | `hold off` | `NFC: released (hold off)` | Operator switched the hold off via `Hold off`; click `Hold on` to re-acquire |
| `refused` | `permission denied` | `NFC: refused (permission denied)` | Permission is `denied` (or refused inside a gesture); no automatic retry |
| `unavailable` | `Web NFC not supported` | `NFC: unavailable` | Browser lacks `NDEFReader` or threw `NotSupportedError` |
| `lost` | `Retrying…` | `NFC: lost (Retrying…)` | Transient non-permission `scan()` startup failure; retrying with back-off |
| `lost` | `Tap to resume` | `NFC: lost — tap to resume` | Startup retries exhausted; tap the status bar to try again |
| `lost` | *(`<error>` while hidden)* | `NFC: lost (<error>)` | Transient `scan()` startup failure while page is hidden; resumes automatically on `visible` or `focus` |

## What Chrome does (verified from Chromium source, `main`, read 2026-12-12)

All paths below refer to `chromium.googlesource.com/chromium/src/+/main`, read on 2026-12-12:

1. **Gesture requirement and identical error string:**
   - `components/permissions/contexts/nfc_permission_context.cc` (lines 42–55, `NfcPermissionContext::DecidePermission`): returns `PermissionStatus::DENIED` immediately when `!request_data->user_gesture`. `DecidePermission` is only reached when the stored content setting is `CONTENT_SETTING_ASK` (`GetContentSettingStatusInternal`, lines 27–40).
   - `third_party/blink/renderer/modules/nfc/ndef_reader.cc` (lines 205–210, `NDEFReader::ReadOnRequestPermission`): rejects `scan()` with `NotAllowedError` and the fixed message `"NFC permission request denied."` for both missing-gesture and real-denial cases.
2. **Permission persistence per origin (answers open question 2):**
   - `components/content_settings/core/browser/content_settings_registry.cc` (lines 469–477): registers `ContentSettingsType::NFC` (`"nfc-devices"`) with default `CONTENT_SETTING_ASK`, valid settings `{ALLOW, ASK, BLOCK}`, `TOP_ORIGIN_ONLY_SCOPE`, and `EXCEPTIONS_ON_SECURE_ORIGINS_ONLY`.
   - `components/permissions/permission_context_base.cc` (`PermissionDecided` lines 685–713, line 702: `bool persist = decision.overall_decision != PermissionDecision::kNone;`; `NotifyPermissionSet` lines 808–825; `UpdateSetting` lines 881–917, lines 895–898 & 912–916): writes an allow decision to `HostContentSettingsMap` with `SessionModel::DURABLE` when `!is_one_time`.
   - `components/permissions/contexts/nfc_permission_context_android.cc` (lines 31–85): passes `persist` through unchanged on allow (only forces `persist = false` on non-interactable denial, lines 59–69).
   - `components/permissions/content_setting_permission_context_base.cc` (lines 39–47 & 58–67): reads back the stored setting from `HostContentSettingsMap` and delegates writes to `PermissionContextBase::UpdateSetting`.
   - `components/content_settings/core/browser/content_settings_utils.cc` (lines 251–269, `GetTypesWithTemporaryGrants`): `ContentSettingsType::NFC` is **not** in the temporary/one-time grant list. Therefore an Allow decision is stored durably per top-level origin (`SessionModel::DURABLE`, subject only to user revocation or Safety Check unused-permission auto-revocation, lines 217–249). Later page loads of the same origin see `CONTENT_SETTING_ALLOW` (`granted`) and can call `scan()` on load without a user gesture.
3. **Reading errors do not cancel the scan:**
   - `third_party/blink/renderer/modules/nfc/nfc_proxy.cc` (lines 143–151, `NFCProxy::OnError`): iterates a copy of `readers_` and calls `OnReadingError` without erasing any reader.
   - `services/device/nfc/android/java/src/org/chromium/device/nfc/NfcImpl.java` (lines 651–700, `processPendingWatchOperations`): converts `TagLostException` to `NdefErrorType.IO_ERROR` and notifies watchers while preserving `mWatchIds` and leaving Android reader mode enabled.
   - `services/device/nfc/android/java/src/org/chromium/device/nfc/NfcImpl.java` (lines 331–336, `cancelWatch`, and lines 53, 514–523, `disableReaderModeIfNeeded`): reader mode is disabled only when watches are removed (`cancelWatch` waits `DELAY_TO_DISABLE_READER_MODE_MS = 500` ms) or the Mojo connection closes.
4. **Exact visibility suspend and resume caller (answers open question 1):**
   - `content/browser/android/nfc_host.cc` (lines 30–31, 97–101, 120–135): `NFCHost` is a `WebContentsObserver`. When `GetNFC` binds `nfc_provider_` (lines 97–101) and on every `NFCHost::OnVisibilityChanged(Visibility visibility)` (lines 120–122), `MaybeResumeOrSuspendOperations` (lines 124–135) calls `nfc_provider_->ResumeNFCOperations()` if `visibility == Visibility::VISIBLE`, and `nfc_provider_->SuspendNFCOperations()` for `Visibility::HIDDEN` or `Visibility::OCCLUDED`.
   - `content/browser/web_contents/web_contents_impl.cc` (`UpdateWebContentsVisibility`, lines 13236–13275; `UpdateVisibilityAndNotifyPageAndView`, lines 5474–5568; `SetVisibilityAndNotifyObservers`, lines 7929–7941): updates both Blink's `PageVisibilityState` (`document.visibilityState`) and `WebContentsObserver::OnVisibilityChanged` from the same transition.
   - `chrome/android/java/src/org/chromium/chrome/browser/tab/TabImpl.java` (`mOcclusionCallback` line 275; `updateWebContentsVisibility` lines 1403–1418; `show` lines 1421–1455; `hide` lines 1496–1505): calls `updateWebContentsVisibility` on tab switch, window/activity hide (app backgrounded or screen off, comment lines 1497–1498), and window occlusion.
   - `services/device/nfc/android/java/src/org/chromium/device/nfc/NfcProviderImpl.java` (lines 58–73) and `NfcImpl.java` (lines 351–362): `suspendNfcOperations()` sets `mOperationsSuspended = true` and calls `disableReaderMode()` while keeping `mWatchIds`; `resumeNfcOperations()` clears `mOperationsSuspended` and calls `enableReaderModeIfNeeded()`. Watches remain registered across background/foreground transitions without a new `scan()` or permission check.
5. **Why `pagehide` and `beforeunload` aborts are removed:**
   - `third_party/blink/renderer/modules/nfc/ndef_reader.cc` (lines 121–126, `NDEFReader::Create`): registers `SchedulingPolicy::Feature::kWebNfc` with `SchedulingPolicy::DisableBackForwardCache()`, so a document using `NDEFReader` is never placed in BFCache.
   - When the document is unloaded or navigated away, Blink calls `NDEFReader::ContextDestroyed()` (`ndef_reader.cc:252-255`) and `NDEFReader::Dispose()` (`ndef_reader.cc:531-533`) -> `NFCProxy::StopReading()`, and `NFCHost::RenderFrameHostChanged()` (`content/browser/android/nfc_host.cc:113-118`) calls `NFCHost::Close()`, which triggers `NfcProviderImpl.close()` (`NfcProviderImpl.java:28-38`) -> `NfcImpl.closeMojoConnection()` (`NfcImpl.java:178-183`) -> `NfcImpl.close()` (`NfcImpl.java:339-342`), disabling reader mode immediately.
   - Aborting in `beforeunload` is actively harmful because `beforeunload` fires before navigation is confirmed (a canceled prompt or non-navigating download/scheme link can fire `beforeunload` while the page stays open, releasing the reader unnecessarily). Aborting in `pagehide` is redundant because Chrome already disables reader mode as the document is destroyed.

## What a web page can and cannot guarantee

**What the page can guarantee:**
- Once the hold is active (`NFC: held`), the page never drops its `NDEFReader.scan()` after a reading, after a reading error (`onreadingerror`), or on `visibilitychange` / `focus` / `beforeunload` / `pagehide`.
- While the page is open and visible in the foreground, Android reader mode stays enabled on Chrome's activity (`NfcImpl.java` lines 483–493, `FLAG_READER_NFC_A | B | F | V | NO_PLATFORM_SOUNDS`), so repeated taps and quick pull-aways stay inside the page instead of falling through to Android's tag/URL dispatcher.
- On a first visit before NFC permission is granted, the page clearly displays `NFC: tap the page to start` and acquires the hold on the first activation-triggering tap anywhere on the page.

**What Chrome does on its own:**
- Suspends Android reader mode whenever the tab is hidden or occluded (tab switch, Chrome backgrounded, screen off) and resumes the existing watch automatically when the tab becomes visible again.
- Stores an allowed NFC permission durably for the origin so subsequent page loads hold the reader immediately without another gesture.
- Tears down watches and disables reader mode when the document navigates away or closes, or when the user revokes the permission (`NFCHost::OnPermissionResultChange`, `nfc_host.cc:137-141`).

**What no web page can prevent:**
- Android dispatching a tag to another application (such as Wallet of Satoshi) when:
  - the phone screen is locked,
  - another application is in front or Chrome is in the background / another tab is active (Chrome suspends reader mode while hidden),
  - an application is configured as Android's **"Always open"** default handler for the card's URL or `lnurlw:` scheme when reader mode is not active (for example before the first gesture on a fresh origin, while `Hold off` is set, or while permission is `refused`), or
  - Android system-level NFC is switched off or the user denies the Chrome NFC permission prompt.
