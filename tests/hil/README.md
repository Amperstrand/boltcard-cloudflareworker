# Phone-as-reader bench harness (`tests/hil/`)

A lockable, reusable harness for the Web NFC test that uses a phone as the reader: Chrome on
the bench phone holds the NFC reader, a card is presented, and the harness records three
verdicts. Python 3.12 and pytest only. `labgrid-client`, `adb`, `ssh` and `node` are run as
subprocesses; nothing here imports the labgrid Python API or talks to a Cloudflare deploy.

Hardware tests are **skipped by default** and run **by hand**: from the coordinator host, or — once
the HP's job VM carries the `node-nfc` kind and the labgrid broker of `kali-live-headless`
`docs/ci-jobvm.md` §10 — through `.github/workflows/ci-hil.yml`, by hand, with the places lent for
the VM's life (`docs/HIL-CI-ON-THE-HP.md`). No scheduled job runs them, and until the harness can
serve the Worker inside the job VM that workflow's `phone-as-reader` job refuses to go green.

## The three verdicts

One bench session (`tests/hil/test_phone_reader_hold.py`, marked `hil`) produces three
verdicts. Each is `pass`, `fail`, or `inconclusive` with a reason and the evidence behind it.

| Verdict | Question | `pass` when |
|---|---|---|
| `reader_hold` | Does the page keep the Web NFC reader held? | every sample in the hold window shows the page visible, NDEF reader present, permission granted, hold state on, Chrome in the foreground, and the phone's NFC service not reporting reader mode off |
| `tap_to_origin` | Did the card tap reach the local Worker from the page's own reader? | the page reports a tag read and the Worker request log gains a card submission |
| `tag_leak` | Did the tag go anywhere it should not? | a tap was observed, Android's log was read, and its window after the mark holds at least one line about NFC and no tag dispatch |

`tag_leak` is `fail` when Android dispatched the tag to another app, when it dispatched the
tag to Chrome as an intent (the page did not hold the reader), or when the foreground left
Chrome with no dispatch line to explain it. It is `inconclusive`, never `pass`, when nothing
observed a tap: a card that was never presented proves nothing about leaks. A card that was
not presented at all is that case, and the verdict says so; a page state that claims a tag
read does not change it, while a dispatch Android logged anyway is still `fail`.

It is also `inconclusive` when a tap was observed but Android's log witnessed nothing: the
log could not be read, or the window after the mark was empty, or it held only lines that are
not about NFC. A log that says nothing about NFC cannot show that nothing was dispatched.
The bench phone is such a phone: in hardware run 7 the page read the tag and the Worker
received it, the log window after the mark was empty, and the harness said `pass`. It now
leaves the verdict `inconclusive`, and a run whose log stays that quiet ends with the leak
test failed rather than green on nothing. `summary.json` says what the verdict rested on:
`notes.tag_leak_witness` holds `logcat_read_ok`, `logcat_read_error`, `logcat_window_lines`,
`logcat_nfc_lines`, `logcat_mark`, and `no_dispatch_witness` (the witness behind "no
dispatch", which is `android logcat` and only on a `pass`), and how the window was taken
(issue #189): `logcat_read_bound` (`mark` or `whole buffer`), `logcat_cleared`,
`logcat_cleared_at`, `logcat_clear_output`, `logcat_mark_read_ok` and `logcat_mark_read`.
The last two pairs are the phone's own answers to the clear and to the mark read, on one
line each, masked, so that a run's record says why its window is what it is. The verdict's
evidence holds exactly the same fields.

A window is bounded by the mark, or, when the mark read gave no timestamp, it is the whole
buffer. After a clear that is the window of the run as much as a bounded one. Without a clear
(the phone refused it, and the mark read gave no timestamp) it is the log as it stood, whose
lines about NFC may be older than the tap: such a window never passes the verdict. It is
`inconclusive`, and the reason names both the phone's answers; a dispatch line in it still
fails the verdict, and the reason says the line may be older than the tap.

When the window was read and says nothing about NFC, the verdict also reads what decides
whether the phone's NFC service logs anything, and names it (issue #189). Three reads under
the lease, and nothing written: the service's own record (`dumpsys nfc`, the lines that
mention logging, debug or verbose), the system properties that decide it, each read by name
(`log.tag.Nfc`, `log.tag.NfcService`, `log.tag.NfcDispatcher`, `persist.log.tag.Nfc`,
`persist.nfc.debug`, `persist.nfc.verbose`, `persist.sys.nfc.verbose_logging`, and
`ro.debuggable`, `ro.build.type`, `ro.build.version.release`, which say what was built and
whether debug logging is possible at all) with the two settings `global` and `secure`
`verbose_logging`, and the sizes of the log's buffers (`logcat -g`). A bare `getprop` is never
run: it prints every property of the phone, its serial among them. The reason ends with
"the phone's NFC logging flags as read under the lease: ..." and its status stays what the
log made it. A read that fails is named as such, with what the phone said, and nothing is
invented; what a read printed is kept from its output alone, and anything it printed to
stderr is an error, said with its exit code. The whole record is in the verdict's evidence
and in `notes.nfc_logging_flags` of `summary.json` (`service_lines`, `properties`,
`settings`, `buffer_lines`, `errors`; null when the flags were not read). The flags are read
for a window that was read and silent, not for one that holds a line about NFC and not for
one that could not be read.

**The window was a tail until issue #189.** `logcat_mark()` gives 0.0 when its one-line read
holds no timestamped line, and a window without a mark was read as `-T 500`: the last lines of
the buffer, not the lines since the mark. Every hardware run that keeps a record of it took
the mark as 0.0 (runs 8 to 11, 2026-12-14 20:28 UTC to 2026-12-15 05:27 UTC), and each kept
exactly 526 lines in its window, four runs hours apart: a tail, whose size does not change
with what the phone logs. So the witness was a tail witness. In runs 8 and 9 the newest lines
still held the tap's five lines of the NFC service, and the verdict passed; in runs 10 and 11
they held no line about NFC, and the verdict was `inconclusive`. Whether the phone logged
more after the tap, or nothing about NFC, is not in those records: they kept the window's
counts and not its text, nor what the mark read had answered. Nothing of the harness empties
or restarts the log (every module of this directory was searched for a `logcat -c`, a reboot,
a logd restart, a `setprop` or a `settings put`: the only log commands are the mark read and
the window read in `phone.py`), and nothing in a run record says why the mark read held no
timestamp. Since issue #189 the log is cleared under the lease before the mark is taken, and
a window without a mark is read whole: no tail is requested anywhere. The next run's record
holds the phone's answers to both, `logcat_mark_read` and `logcat_clear_output`, and the
window's own text, `logcat-window.txt`: a question about a run's lines then never needs a
new run to answer it.

`tap_to_origin` also rests on a log, the Worker's request log. When the dev script does not
give it, before the tap or during the tap window, no request in it is counted as the tap's:
a request older than the tap cannot be told from the tap's own without the log as it stood
before. The verdict is then `inconclusive`, and `notes.worker_log_read_error` in
`summary.json` says when the read failed.

`tap_to_origin` is `fail`, with the cause, in two cases that used to end `inconclusive`. When
the card source did not present the card, because the stored address is one the login page
refuses. And when the page read the tag and refused its address: the login page keeps a tag's
address only when it starts with `https://`, `lnurlw://` or `lnurlp://`, and reports
`NDEF URL extraction failed` to the Worker otherwise. The harness reads that report from the
Worker's log for the tap window only; a report logged before the window is not this tap's.
Other reports of the page are quoted in the reason and do not decide the verdict.

**Screenshots are taken only with a check of the page, and a check is not a promise.** The login
page shows a card's keys and identifier after a tap, and a screenshot keeps pixels. Before each of
the four captures the harness asks the page to hide everything of the kind (`CARD_DATA_SCAN_EXPR`
in `phone.py`: text holding a hex run as long as a key, an identifier or a CMAC, a tap parameter,
every canvas, and form values), and the page's own containers of it whatever their content
(`CARD_DATA_CONTAINERS` in `phone.py`: the key preview of each view; the raw tap, `#ndef-raw` of
the login view and `#pub-ndef` and `#priv-ndef` of the public and the private view; and the
identifier of each view that shows one, `#pub-uid-display`, `#priv-uid-display`,
`#undep-uid-display`, `#term-uid-display` and `#wiped-uid-display`; the five of issue #174 and
the six of issue #182, which exist empty from load and are filled after the Worker's
answer). The page renders its keys after the Worker's answer, which the harness does not wait for,
so one look is not enough: the page is looked at, the harness waits a moment
(`screenshot_settle_s`, 0.3 s), and the page is looked at again. When the second look finds card
data that was not there before, it is hidden, the wait is taken again, and the page is looked at
once more. The image is written only when the page answered at every look, is the visible tab,
nothing of the kind remains shown, and nothing new of it appeared at the last look. Otherwise no
image is written and `notes.screenshots` in `summary.json` says which capture was skipped and why
(one entry per capture). An entry for a written image says how many looks it rested on
(`card_data_scans`) and how many elements were hidden at the last one (`card_data_hidden`). The
page is asked to show everything again after each capture. The looks are made while a capture is
prepared: they do not see a page that renders card data after the last of them. The containers
close that window for what lands in them, because their style is injected at the first look,
before they are filled. The page fills each view's identifier, and the public and the private
view's copy of the tap's address, right after the Worker's answer, as it does the key preview, so
they are in the list too (issue #182). Kept out of the list on purpose, under the content rule:
the three error boxes, the issuer fields, and the wipe JSON with its QR code. The error boxes can
hold a raw tap on a malformed card, an address with `p` or `c` alone or one the page cannot
parse; the rule matches such a value at a look, and hiding the boxes by rule would erase every
diagnostic message from every image. The issuer fields hold a label, never a key. The wipe JSON
and its QR code are filled only by the `GET WIPE KEYS` button, which the harness never taps, and
the QR code is drawn into a container that is hidden at every look already.
Outside the containers the rule is by content, seen at a look: an element the
page adds elsewhere later is covered at the next look without a list to maintain, and a render
elsewhere after the last look is still captured, so each image is a check made at the time of its
capture, not a promise about the page. A test holds the list of containers against the page's
template and script, and that none of them holds the start button (the `Allow` prompt is Android's
own, not in the page). A test also reads out of the script the elements it fills with the card's
identifier or the tap's address, and holds each of them to the list. The check with the second look
is proved by the fakes and by reading, and
ran once on hardware (run 9, below: two looks at each capture, nothing new at the second); a run
with keys rendered inside the settle would prove the third look. The containers' rule is proved by
the fakes and by reading, and ran once on hardware (run 10, below: four images written under it,
two looks at each, nothing new at the second). That run does not show a container filling after the
last look, which is the window the containers close, and its count of hidden elements does not by
itself witness that the style was applied.

Each sample has two witnesses. The page says what it holds (`holdState`), and the phone's NFC
service says whether a reader-mode client exists at all (`mEnableReader: true|false` in
`dumpsys nfc`, recorded as `nfc_reader_mode`). A page that says it holds the reader while the
service says reader mode is off is not held. A service that prints nothing of the kind reports
`null`, which does not count against the sample.

## Layout

| File | Role |
|---|---|
| `bench.py` | bench lock (`flock`, non-blocking), labgrid places, device identity probe |
| `phone.py` | `Phone` over a transport: screen state, Chrome, CDP page state, UI taps, logcat |
| `cdp.py` | the one DevTools program: lists and closes tabs, reads the live tab, grants the permission; run in-process or, as `python3 -c <this file>`, on the bench host |
| `site.py` | local Worker on a loopback port through `scripts/dev/worker.mjs`, `adb reverse`; the page's reports in the Worker's log |
| `card_source.py` | how the card is presented: `operator`, `relay`, or `nucula` (the factory) |
| `card_source_nucula.py` | the Nucula board as the tag: one serial console session over `ssh` |
| `card_source_acr.py` | read-only reader of the real card through the bench's ACR1252; the login page's address rule, applied to the stored message before it is presented |
| `verdicts.py` | verdict rules and the session that produces them |
| `evidence.py` | per-run evidence directory with redaction |
| `conftest.py` | `--hil` and the bench fixtures |
| `fakes.py` | fake DevTools and status servers, fake executables, decoy-only PATH |
| `defect_injection.py` | mutates a scratch copy and checks that each mutation fails a test |

## Fake suite (no hardware, no network)

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/ -v
```

The suite passes in about half a minute with every bench tool replaced by a fake. It covers:

- a busy bench lock skips and names the holder; an existing lock file is opened read-only
  so `fs.protected_regular = 2` on `/tmp` never refuses it, while this run's holder label is
  written to a writable sidecar (`<lock>.holder`, falling back to `<lock>.holder.<uid>`) and
  removed before unlock; `read_lock_holder` checks both the lock file and the sidecar;
- a busy labgrid place skips, names the holder, and gives back the places already taken; the
  bench lock is verified to be held with this session's holder JSON before any
  `labgrid-client acquire` call and until after every `release`;
- a device that reports a different serial than the labgrid place fails closed and releases
  everything; a compound camera seat (`f469-specter-film`) that exports an extra board serial
  alongside the primary phone serial passes the cross-check while disagreeing serials still
  fail closed; a place that is not reported as held by this session after `acquire` is given
  back and never used;
- the real `test_phone_reader_hold.py` module run end to end under pytest with fake
  `labgrid-client`, `adb` and `node` executables and loopback-only fake Worker and DevTools
  servers, in a subprocess whose `PATH` holds only decoys for the real tools;
- each verdict scenario: held, hold dropped, tag dispatched to another app, tag dispatched to
  Chrome as an intent, no tap, and a page covered by another tab (the drop is reported, the
  covering tab is closed, the page comes back);
- the browser as the hand runs of 2026-12-13 left it, both defects in fakes that were red
  before their fix. A stale tab of the harness's own address, hidden and frozen (it completes
  the socket handshake and never answers): the harness closes every tab of that address before
  it opens the page, never a tab of another address nor one of a longer port. A reader that
  finds a frozen tab: it takes the tab that is visible and answers, skips the frozen one
  within a short bound, reports a page that answers while hidden as hidden, retries a bounded
  number of times when nothing answers, and gives up with a reason instead of waiting. A fresh
  address whose NFC permission is still a prompt: the harness grants it for its origin before
  the page is opened and the page then arms itself (it is not tapped again); a refused grant
  stops the run before anything is opened and gives the port forward back. A page that is not
  holding the reader at the end of the hold window is waited for before the card is presented
  (the hold verdict stands as recorded). The same program text is exercised over a fake `ssh`
  as runs on the bench host;
- the logcat window: the log is cleared once before the mark is taken (`logcat -c`, the default
  buffers only), reads are bounded on the phone with `-T <mark>`, a read without a mark takes the
  whole buffer and never a tail, lines at or before the mark are never counted, and text `adb`
  reads decode with UTF-8 replacement while binary reads (`screencap -p`) stay byte-exact. Every
  other command output read as text decodes the same way (the Worker
  commands over `ssh` and local, the card reader's answer, the relay bridge's status), so a
  byte that is not UTF-8 never stops a read;
- redaction: card tap parameters (`p=`, `c=`), serials, MAC addresses, and non-loopback
  IPv4/IPv6 addresses never reach an evidence file (loopback addresses stay readable);
- a stored address the login page would refuse: the message's records are decoded with the
  page's own rule, and the page's prefix table, its accepted schemes and its refusal sentence
  are read from `static/js/nfc.js` and `static/js/login.js` by a test, so a change there fails
  here. URI records, absolute-URI records (type name format 3, whose TYPE is the
  address) and text records are read as the page reads them. An accepted address is
  returned. A refused one stops the run naming the cause and the fix, describing the
  address by its origin, path and the fingerprints of its query values.
  This is proved on the reader, on the board with the real remote program (nothing is sent to
  the board), and through the real module end to end (`tap_to_origin` `fail`, `tag_leak`
  `inconclusive`, no card value in any evidence file);
- the page's own report of a refused tag, in the shape the Worker logs it (a coloured warning
  line and JSON that runs over several lines), fails the tap verdict and names the report. A
  report from before the tap window is not blamed on the tap;
- the Worker port: the harness asks for the pinned port by default, and a dev script that
  reports it taken, as the real one does, stops the run before anything is asked of whatever
  listens there;
- the board as the card source, with the module's real remote program run by a fake `ssh`
  against a fake pyserial board: the port is found by USB identity and never by device
  number; an identity mismatch, a missing board, or two boards stop the run before the port
  is opened; data-terminal-ready and request-to-send are cleared before the open; one session
  serves the whole run (one open, one close); every command waits for the board to settle;
  a board that does not answer, a board with its NFC front end off, and firmware without the
  presentation verb stop the run and release the place; the console trace carries no card data
  and no serial;
- the real hardware module end to end with the board in both message modes, a busy board
  place (skips, names the holder, never reaches the board), a console held by another
  process (skips, names the holder), and a card-message run with no card on the reader (stops
  before the board is opened);
- the read-only card reader against a fake pyscard stack that records every APDU: the
  contactless slot is matched by name; the exact command sequence of a read; the allow-list
  refuses every other APDU, including the two forms rejected by hand on this reader; a card
  that is not Type 4, a missing card, a missing pyscard, two readers, a busy ACR place, and
  the identifiers file (optional, mode `0600`, refused inside the checkout).

The guard has its own test: without `--local-adb` the harness reaches for `ssh`, which must
hit the decoy. Remove the decoys and that test fails.

To check that the tests are not vacuous:

```bash
PYTHONDONTWRITEBYTECODE=1 python3 tests/hil/defect_injection.py
```

It copies `tests/hil` to a scratch directory, applies one code mutation at a time (places
never released, identity mismatch accepted, leak verdict ignoring external dispatch, hardware
tests running without `--hil`, board opened with data-terminal-ready asserted, card data not
redacted, card APDU allow-list disabled, stale tabs never closed, the permission never
granted, a refused grant ignored, a frozen tab preferred over a visible one, a covering tab
never closed, closed behind an app, or looked for among tabs of another address, the NFC
service witness ignored, a held page tapped
again, a card presented although the page refuses its address, a refused address quoted in
full, the `http` and `https` identifier codes swapped, only the first record of a message
looked at, a card that was not presented counted as no tap, the page's refusal of the tag
ignored, the page's reports read from the whole Worker log, a leak verdict passing on a log
that says nothing about NFC, a Worker log that could not be read taken for an empty one,
command output that is not UTF-8 crashing a read, the
summary naming a witness the verdict did not have, an unread log reported as one without NFC
lines, an image written although the page is hidden, still shows card data, or could not be
read, the page's own containers of card data left out of the injected style, one of the six
identifier and raw-tap containers among them left out alone, the style withheld
while the content rule finds nothing, the port of the harness's own address, or of the browser's
debugger socket, read outside its guard, the Worker port not pinned, the log never cleared
before the mark, an unmarked read falling back to a tail of the log, the mark read's own
answer left out of the evidence, a window that cannot be bounded to the tap taken for a
witness, the window's kept text not masked or not bounded, the NFC logging flags left out of
the reason of a silent window or said read and never read, and so on), and requires a test to
fail for each. A mutated copy that cannot be imported does not
count as a kill. The copy includes the few repository files a test reads as an outside
oracle (`scripts/pcscd-bridge.py`, `static/js/nfc.js`, `static/js/login.js`,
`templates/loginPage.ts`, `scripts/dev/lib.mjs`, `tests/conformance/ntag424-vectors/vectors.json`).

The address decoder has a parity run of its own, by hand: the page's own `extractNdefUrl`,
taken out of `static/js/nfc.js` as it is and run under `node`, against the Python decoder on a
corpus of synthetic messages. The two must agree on every message, refused or accepted, and on
the address. The corpus and the script (`corpus.py`, `page.mjs`:
`python3 corpus.py && node page.mjs`, with `HIL_TREE` naming the checkout under test) are kept
with the campaign's evidence, in `evidence/W4H2D/page-parity`, not in this directory. The
corpus covers URI records with every identifier code, absolute-URI records, text records and
hand-built multi-record messages. The fake suite pins the page's constants but cannot run this
comparison: it does not need a real `node`. The run does not prove two things: the mapping of
an NDEF record to a Web NFC record is the Web NFC specification's, written out in `page.mjs`,
and Chrome itself is not run; and no card with an absolute-URI record has been read on the
bench.

## How a session prepares the browser

In this order, each step bounded and each failure recorded in `summary.json` under `notes`:

1. `adb forward` of `--cdp-port` to Chrome's DevTools socket.
2. **Stale tabs are closed.** One login tab is left per run. Every tab of the harness's own
   loopback origin goes (`/json`, then `/json/close/<id>`); nothing of another address is
   touched. The count is `stale_tabs_closed`.
3. **The NFC permission is granted** for the harness's origin (`Browser.grantPermissions` on
   the browser-level socket). The permission belongs to the address: with it still a prompt
   the page never arms by itself. A refusal stops the run here (`nfc_permission_grant`).
4. The page is opened and read once. A page that already holds the reader is left alone: the
   button shows the opposite action while the hold is on, and tapping it would release the
   reader (`start_tap`). Only a page that does not hold it gets the start button, then the
   `Allow` prompt when there is one.
5. Hold window. A sample that shows the page hidden while Chrome is the foreground app has a
   covering tab: the other tab that reports itself visible. It is closed (`covering_tabs_closed`,
   and on the sample). The sample that saw the drop stands: the verdict reports it. Only a page
   served from this phone is looked for there (http or https on a loopback address by any of its
   names, with its port): a tab of another address is neither evaluated in nor closed.
6. Before the card is presented, a page that is not holding the reader is waited for, up to
   `--start-timeout` (`page_before_presentation`). A hidden page holds no reader, and the
   system then dispatches a tag lying in the field. If the page still does not hold, the card
   is presented anyway and the note says so.
7. **The log is cleared, then the mark is taken.** Under the same lease, right before the card
   is presented: `adb shell logcat -c` (the default buffers and no other), then the newest
   line's time (`logcat_mark`). `notes.tag_leak_witness` in `summary.json` says whether the
   phone accepted the clear (`logcat_cleared`) and when, by the harness's clock
   (`logcat_cleared_at`), what the clear and the mark read answered (`logcat_clear_output`,
   `logcat_mark_read`, masked), and whether the window is bounded by the mark or is the whole
   buffer (`logcat_read_bound`). A refused clear does not stop the run: the window is then
   bounded by the mark alone. The log used never to be cleared, and a window without a mark
   was read as a tail of the last 500 lines (issue #189, below).

## What the fakes cannot prove

The fakes show that the harness takes the bench in the right order, lets go of it in every
failure path, and classifies observations correctly. They say nothing about the real phone,
the real Chrome build, the real Android logcat format on the day, or the real labgrid
coordinator under contention. Those need a hardware run.

The hardware runs are in the campaign's handoff directory, each with its `pytest.out` and its run
directory: runs 3 to 9 of 2026-12-14 under `evidence/W4` (`hardware-run3` to `hardware-run9`),
and run 10 of 2026-12-15 under `evidence/W5` (`hardware-run10`):

- **Run 3**: the page never held the reader (the start button was not found, and no manual
  coordinates were given). `reader_hold` failed, `tag_leak` failed, `tap_to_origin` was
  `inconclusive`.
- **Runs 4 and 5**: the reader was held for all 11 samples of the 60 s window, and no tap
  reached the page or the Worker. `reader_hold` passed; the other two verdicts were
  `inconclusive`.
- **Run 6**: all three verdicts passed with a URL record the board presented (the bench
  address). Android's log window after the mark held five lines of the NFC service and no
  dispatch line.
- **Run 7**: all three verdicts passed with the stored message of the real card, read on the
  ACR1252 and presented by the board; the Worker answered the page's request with HTTP 200.
  Android's log window was empty. The harness of that day passed the leak verdict on it; it
  now leaves that verdict `inconclusive` (above, under `tag_leak`).
- **Run 8**: all three verdicts passed with the stored message of the real card, read on the
  ACR1252 and presented by the board, as in run 7 (`--card-source=nucula --card-message=card`).
  The page held the reader for all 11 samples; the Worker answered the page's card request
  with HTTP 200. Android's log window after the mark was read: 526 lines, five of them of the
  NFC service, and no dispatch line. This is the first run under the screenshot rule, as it was
  that day (one look before the settle): all four images were written, with 13 elements of card
  data hidden before the after-tap capture. The after-tap image was checked by a scan of its
  rows of ink, not by eye: the five key rows keep their labels (`K0` to `K4`) with nothing
  beside them.
- **Run 9**: as in run 8 (`--card-source=nucula --card-message=card`): all three verdicts
   passed, the page held the reader for all 11 samples, and the Worker answered the page's card
   request with HTTP 200. Android's log window after the mark was read: 526 lines, five of them
   of the NFC service, and no dispatch line. This is the first run under the rule with the second
   look: all four images were written with two looks at each capture and nothing new at the
   second, with 6 elements of card data hidden before the tap and 13 after it. No run has had
   keys render inside the settle, which would prove the third look.
- **Run 10**: as in runs 8 and 9 (`--card-source=nucula --card-message=card`), on 2026-12-15:
  `reader_hold` and `tap_to_origin` passed (the page held the reader for all 11 samples; the Worker
  answered the page's card request with HTTP 200), and `tag_leak` was `inconclusive`: Android's log
  window after the mark was read, 526 lines, and none of them was about NFC (above, under
  `tag_leak`; the mark of that run was 0.0, so the 526 lines were a tail of the log), so the
  leak test of that run ended failed. This is the first run with the page's own containers of
  card data in the injected style. All four images were written, with two looks at each capture
  and nothing new at the second, and with 6 elements of card data hidden before each of the
  three captures before the tap and 13 after it. The run does not show a container filling
  after the last look, and the counts do not by themselves witness that the style was applied.
- **Run 11**: as run 10, on 2026-12-15 05:27 UTC (`evidence/W5`, `hardware-run11`): the same two
  passes and the same `inconclusive` leak verdict, with the same 526 lines and none about NFC.
  Runs 8 to 11 all kept a window of exactly that size and a mark of 0.0 (under `tag_leak`, above).

These runs showed, on this phone and this board:

- that `nfc url` and `nfc ndef` on the board make the phone's Chrome read the tag and send the
  card request to the Worker (runs 6 to 10);
- that the real card's stored message is read back and presented (runs 7 to 10);
- that `Browser.grantPermissions` is accepted on this Chrome build without a refusal (every
  run). In run 3 the page did not hold the reader afterwards. The page held the reader for the
  whole window in runs 4 to 8, after a manual `Allow` on that address (issue #128): from run 4
  on the harness found no prompt to answer and the page already held the reader. The grant
  alone arming the page is not shown.

No run has shown:

- that a tag dispatched to another app, or to Chrome as an intent, is recognised in the log:
  no run has produced a dispatch line for the parser to match (the parser accepts
  `cmp=pkg/class` and `cmp=ComponentInfo{pkg/class}`, and epoch or threadtime timestamps);
- where the `Start NFC Scan` button and the `Allow` prompt are: run 3 did not find the button,
  and from run 4 on the page already held the reader;
- that a hidden tab of this Chrome build stops answering the way the fake frozen tab does, and
  how long a freshly opened tab takes to answer on the day;
- that closing a covering tab makes the page visible and armed again: no run has met one (the
  stale tabs of runs 4 to 8 were closed before the page was opened);
- the screenshot rule with its third look (runs 9 and 10 wrote their images with two looks at each
  capture), and a container of card data filling after a capture's last look: run 10 is the first
  run with the page's own containers in the injected style, and it shows no such fill, so the
  window the containers close is still unproved on hardware;
- real timing: how long after the tap the Worker logs the request;
- any card other than the one on the bench that day, and any card whose address is an
  absolute-URI record.

## Hardware run (by hand, from the coordinator host)

Start the run on the **coordinator host** (the host where `labgrid-client places` works and
where the cross-project bench lock `/tmp/amperstrand-bench.lock` is shared). The defaults run
`labgrid-client` as a local subprocess and reach `adb`, Chrome DevTools, and the local Worker
on `--bench-host` over `ssh -o BatchMode=yes`.

Running a hardware session directly on the phone/small host with `--local-adb --local-site` is
**not supported today**: those switches exist for the fake suite. On the small host,
`/tmp/amperstrand-bench.lock` is not shared with coordinator-host lanes, `labgrid-client` is
invoked locally with no SSH wrapper, `--local-adb` zeroes the Chrome open/permission settle
waits in `test_phone_reader_hold.py`, and `--card-source=relay` and `--card-source=nucula`
always connect over `ssh`.

Prerequisites, checked by the harness before it touches anything: the bench lock is free,
both labgrid places are free, and the phone reports the serial the places export.

On the phone: Chrome installed, NFC on, screen unlocked, USB debugging authorised. The
harness never sends a PIN; it wakes the screen and refuses to continue if the phone is
locked.

```bash
cd <checkout with this branch>
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_phone_reader_hold.py -v -rs \
  --hil --card-source=operator --evidence-dir=/tmp/boltcard-hil-runs
```

The session takes the lock and the places, opens `/login` in Chrome, taps `Start NFC Scan`
and `Allow` if they are shown, samples the page for 60 seconds, then prints a prompt and waits
up to 45 seconds for the operator to present a card. Run it in an interactive terminal.

Pass path-valued options glued to their name (`--evidence-dir=/tmp/...`). A bare path
argument makes pytest move its rootdir to the common ancestor of the checkout and that path,
which slows collection and imports any `conftest.py` found in between; the harness refuses
such a run before any fixture executes.

| Option | Default | Meaning |
|---|---|---|
| `--hil` | off | enable hardware tests |
| `--card-source` | `operator` | `operator`, `relay`, or `nucula` (the board presents the tag) |
| `--card-message` | `bench` | with `nucula`: `bench` (a bench address with a dummy signature) or `card` (the stored message read from the real card on the ACR1252) |
| `--bench-card-url` | `https://bench.example/login?p=<synthetic>&c=<synthetic>` | the `https` address presented in `bench` mode |
| `--board-place` | `ccid-nucula` | labgrid place of the board, held for the whole card-source session |
| `--board-serial` | unset | expected USB serial of the board; never printed or written to evidence |
| `--board-port-glob` | `usb-Espressif_USB_JTAG_serial_debug_unit_*-if00` | pattern of the board's by-id port name on the bench host |
| `--board-by-id-dir` | `/dev/serial/by-id` | directory of by-id port names on the bench host |
| `--board-boot-seconds` | 26 | wait after the console open before the first command (the open resets the board) |
| `--python-bin` | `python3` | Python on the bench host for the board console and the card reader programs |
| `--acr-reader-match` | `ACR1252,PICC` | name parts that must all occur in the contactless reader's name |
| `--card-identifiers-file` | unset | optional protected file outside the checkout that keeps full card identifiers |
| `--bench-host` / `--ssh-user` | `ai-legion-small` / `root` | remote phone host where `adb` and the Worker run, over `ssh -o BatchMode=yes` |
| `--phone-place` / `--camera-place` | `phone-s20` / `f469-specter-film` | labgrid places held for the run |
| `--hold-seconds` / `--sample-interval` | 60 / 5 | hold window and sampling period |
| `--start-timeout` / `--tap-timeout` | 10 / 45 | wait for the reader to be held; wait for the tap |
| `--manual-nfc-tap` | unset | `X,Y` used only when the start button is not found |
| `--worker-port` | 8890 | loopback port of the local Worker: the first of the dev script's pool (`scripts/dev/lib.mjs`). The NFC permission belongs to this address. `0` lets the dev script pick; the address then moves with the pool and needs a grant of its own. A taken port stops the run: with `PORT` set the dev script never falls back to another port |
| `--cdp-port` | 9222 | loopback port forwarded to Chrome DevTools |
| `--remote-repo-root` | see `site.DEFAULT_REMOTE_REPO_ROOT` | checkout on `--bench-host` that serves the Worker |
| `--evidence-dir` | `/tmp/boltcard-hil-runs` | base directory; each run gets its own `run-<stamp>-<pid>` |
| `--local-site` / `--local-adb` | off | fake-suite switches to run the Worker or `adb` locally instead of over `ssh` (not supported for hardware runs on the small/phone host) |

Every option except the three switches (`--hil`, `--local-site`, `--local-adb`) has an
`HIL_*` environment twin (`HIL_BENCH_HOST`, `HIL_HOLD_SECONDS`, ...).

What a run does and does not do:

- Acquires in the order bench lock, labgrid places, identity probe, and releases in reverse
  order in `finally`. An existing `/tmp/amperstrand-bench.lock` is opened read-only so
  `fs.protected_regular = 2` does not refuse it when another user owns the file; this run
  records its holder JSON in `/tmp/amperstrand-bench.lock.holder` (or `.holder.<uid>` if a
  sticky-directory replace is refused) and unlinks the sidecar before unlocking. A busy lock
  or place skips with the holder's name; a serial mismatch fails, with no override.
- Holds `phone-s20` and `f469-specter-film` for the whole session and releases them in reverse
  order afterwards. There is no standalone camera place on the coordinator (passing a name
  like `s20-camera` fails with `matches nothing` and rolls back `phone-s20`); `f469-specter-film`
  is the filming seat for this phone and also covers the Specter console place, so other lanes
  wait for the run to end. If `f469-specter-film` exports another device's serial alongside
  the phone's serial, the identity probe accepts it as long as `phone-s20`'s unambiguous
  serial is among the serials exported by `f469-specter-film`; if `f469-specter-film` exports
  serials that do not include the phone's serial, the run fails closed.
- Never holds the ACR place. With `--card-source=relay` it starts the `boltcard-relay-bridge`
  unit, which takes that place itself for each client session. With `--card-source=nucula`
  and `--card-message=card` it only looks, read-only, at who holds that place, and stops
  naming the holder if another lane has it.
- With `--card-source=nucula` it holds `ccid-nucula` from the start of the card source until
  the run ends, last taken and first given back, and opens the board's console exactly once.
- Starts the Worker with `scripts/dev/worker.mjs start` under `DEV_ENV=hil-phone` with
  ephemeral storage, and stops only that. It never deploys.
- Clears the phone's log once per session (`adb shell logcat -c`, the default buffers and no
  other), under the lease, right before it takes the mark of the tap window. It bounds
  `read_logcat_since` on the device with `logcat -d -v epoch -T <mark>`, and without a mark
  reads the whole buffer with no bound at all (it used to read `-T 500`, a tail: issue #189),
  while decoding text `adb` output with UTF-8 replacement (keeping
  binary `screencap -p` byte-exact), leaves no file on the phone (`uiautomator dump /dev/tty`),
  and removes the `adb forward` and `adb reverse` entries it created. When the window of the
  tap is silent it reads the phone's NFC logging flags with three reads (`dumpsys nfc`, the
  named `getprop` loop with two `settings get`, `logcat -g`) and writes nothing for them.

Evidence is written under the run directory: `verdicts.jsonl`, `samples.jsonl`,
`logcat-nfc.txt`, `logcat-window.txt`, `worker-requests.log`, `summary.json`,
`screenshots/`, and, with the board as the card source, `nucula-console.txt`
(every line the console printed, seconds since the
open in the first column; card data, MACs and the board's serial are masked, command echoes
are replaced by `<command echo redacted>`). `logcat-nfc.txt` holds the window's lines about
NFC and nothing else; `logcat-window.txt` holds every line of the window (issue #189), as
the phone logged it and with its timestamps, masked the same way as a report from the page
(addresses, card data, serials, and no run of hex as long as a card identifier, a key or a
stored message). It is bounded by size only: the first `LOGCAT_WINDOW_KEEP_LINES` (5000)
lines at most, and when more came a last line that is not a log line says how many were kept
and how many were not. `notes.logcat_window_text` in `summary.json` says the same
(`file`, `lines`, `kept`, `cut`). A window that was not read writes an empty file;
`notes.tag_leak_witness.logcat_read_ok` says when that is so. `summary.json` names the card
source, the presentation the board confirmed (`notes.card_presentation`), the trace file
(`artifacts.card_source_trace`), and `run_stopped`: empty, or `card_address_refused` when the
run stopped before the card was presented.

`summary.json` also keeps `options`: every option of the harness's group as the run resolved
it, by its spelling (`--hold-seconds`, `--evidence-dir`, ...). Each value is the default, the
environment or the command line, whichever won, and a path is the path it is, so the run can
be repeated exactly. `--board-serial` is the one exception: it is recorded as `true` or
`false`, given or not given, and its value is never written, as everywhere in evidence. The
redaction of every evidence file applies to these values too (a `--bench-card-url` given with
tap parameters is recorded with them masked). The command lines of the hardware runs before
this was written were not kept, are not in `evidence/W4`, and are not reconstructed.

### The board as the card (`--card-source=nucula`)

With the board as the card source nobody presents anything by hand: after the hold window the
harness tells the board, over its serial console, to present a tag, and the phone's Chrome
reads it. The board keeps presenting for 120 seconds or until the harness sends `nfc stop`.
The console is reached on `--bench-host` with the same `ssh -o BatchMode=yes` as the rest of
the run; the board's firmware must have the `nfc url` and `nfc ndef` console verbs.

```bash
cd <checkout with this branch>

# a bench address: no card needs to be on the reader
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_phone_reader_hold.py -v -rs \
  --hil --card-source=nucula --card-message=bench --evidence-dir=/tmp/boltcard-hil-runs

# the stored message of the real card, lying on the ACR1252 contactless field
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_phone_reader_hold.py -v -rs \
  --hil --card-source=nucula --card-message=card --evidence-dir=/tmp/boltcard-hil-runs
```

What the card source does, in order:

1. Takes the board's labgrid place (`--board-place`). A busy place skips the run and names
   the holder.
2. In `card` mode only: looks, read-only, at who holds the ACR place, then reads the card once
   so a missing card stops the run before the board is touched. Only the masked identifier is
   written.
3. Looks for the board on the bench host by its USB identity in `/dev/serial/by-id`, never by
   device number. No board, or two boards without `--board-serial`, stops the run. A serial
   that does not match `--board-serial` stops the run and prints neither serial. A console
   that another process already has open skips the run and names the holder.
4. Opens the console once, with data-terminal-ready and request-to-send cleared before the
   open. The open resets the board; the first command is sent after `--board-boot-seconds`
   (a hand-run trace showed the prompt about 15 seconds after the reset), and every later
   command goes to the remote side, which holds it until that time has passed.
5. Sends the read-only `nfc` status query until the board answers `nfc: idle`. `nfc: off`
   stops the run, and so does no answer within 60 seconds of the open. The session keeps the
   console open for the whole run: one open, one close.
6. At presentation time sends `nfc url <address>` (`bench` mode) or `nfc ndef <message>`
   (`card` mode, after reading the stored message again and decoding it with the login page's
   address rule; an address the page would refuse stops the run here and nothing is sent to
   the board), and takes the board's `presenting ...` line as the only confirmation. `error:`
   stops the run; `usage:` means the board's firmware has no presentation verb and stops the
   run saying so.
7. At the end sends `nfc stop`, closes the console, and gives the board's place back.

The console-holder check scans `/proc/*/fd` on the bench host and needs the `root` ssh user
it runs as by default. Under another user it reports no holder, and the open then fails with
the device's own "Device or resource busy" error. The board host needs `pyserial` for the
Python named by `--python-bin`; `card` mode also needs `pyscard` there.

The bench address carries a synthetic signature, so the Worker is expected to reject the
login; `tap_to_origin` asks only that the page read the tag and the Worker logged the card
request.

### Real cards (`--card-message=card`): three preconditions

Three conditions have to hold before a real card can produce a tap, and each one fails
silently: without it the run ends `inconclusive` with `no tap observed`, and nothing on the
bench says why. They were found on 2026-12-14, in runs 3 to 7.

1. **The card's stored address starts with `https://`, `lnurlw://` or `lnurlp://`.** The login
   page keeps a tag's address only then (`static/js/nfc.js`, `extractNdefUrl`, compared
   without regard to case). Anything else is read and dropped, and the page reports
   `NDEF URL extraction failed` to the Worker. The harness decodes the stored message with the
   page's own rule before every presentation and stops the run when the page would refuse: the
   board is never told to present, `tap_to_origin` is `fail` with the cause and the fix,
   `tag_leak` is `inconclusive`, and `summary.json` says `run_stopped: card_address_refused`.
   The cause names the kind of address (plain `http`, another scheme, no address record). The
   address itself is given as origin, path and the fingerprints of its query values, never as
   its values. To burn a card with an accepted address:

   ```bash
   bolty-cli burn --issuer-key <key> --url 'https://<host>/?p={picc:uid+ctr}&c={mac}' --confirm-uid <uid>
   ```

   In an NDEF URI record the identifier code `0x04` means `https://` and `0x03` means
   `http://`, which the page refuses. The run that passed on the bench used a card with an
   `https://` address, and its tap reached the local Worker.

2. **The NFC permission is granted for the Worker's address.** The permission belongs to the
   address, not to the phone, which is why `--worker-port` defaults to `8890`. On this Chrome
   build a DevTools grant (`Browser.grantPermissions`) did not make the page arm by itself
   (run 3; issue #128). Open the page once by hand on that address and answer `Allow`: the
   grant then holds for that address. With another port the page asks again. When the port is
   taken the run stops, because with `PORT` set the dev script never moves to another one.

3. **The Worker knows the card's issuer key.** The harness's Worker runs `wrangler dev` in the
   checkout on `--bench-host` (`--remote-repo-root`). It takes `ISSUER_KEY` from that
   checkout's `.dev.vars`, which is placed by hand: the harness neither sets it nor checks it.
   A card has to be burned for exactly that key. When it is not, the Worker still answers the
   tap, with `POST /login 400` and no matching issuer key. `tap_to_origin` passes then,
   because it asks only that the tap arrived; the status of the request is in
   `worker-requests.log`. There is no `--issuer-key-file`: no way was found to hand a key to
   `wrangler dev` on the bench host that keeps it out of the process list and out of the
   checkout other lanes share. A check that compares key fingerprints before the run is the
   open question this change records.

A real-card run, in the form that passed on the bench on 2026-12-14. The exact command line
of that run was not kept:

```bash
cd <checkout with this branch>
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_phone_reader_hold.py -v -rs \
  --hil --card-source=nucula --card-message=card --worker-port=8890 \
  --evidence-dir=/tmp/boltcard-hil-runs
```

**The real card is only read.** The card message mode reads the stored message of the card
lying on the ACR1252 contactless field. The reader selects the NDEF application, the capability container and the NDEF file over ISO-DEP, then
reads the NDEF file with READ BINARY in chunks of at most 16 bytes, after the two-byte
message length. The identifier is the UID in the card's GET VERSION answer. That is the read
path of the boltwipe driver (design only; no code was copied) and of this repository's
`scripts/pcscd-bridge.py`. The bench card is an NTAG 424 DNA in Type 4 Tag configuration; the
commands and where each comes from are cited beside the constants in `card_source_acr.py`.
Two other read forms were tried by hand on this reader and are not sent: the direct
passthrough with a reader-to-tag prefix, and the block read by page. The stored-message read
was proved on hardware twice, in runs 7 and 8 (`evidence/W4/hardware-run7`,
`evidence/W4/hardware-run8`): the reader read the card's message over ISO-DEP and the board
presented it. That is one card. For any other the
fakes prove the command sequence, the allow-list and the parsing, not the card's answer.

- Every APDU passes a read-only allow-list before it is transmitted; a card that does not
  select the NDEF application stops the run instead of triggering another read form.
- The reader never authenticates. Only a failed authentication feeds the card's lockout
  counter, so no read can lock the card.
- The card is read again for every presentation. A card taken off the field stops the run.
- Full identifiers never reach evidence: the trace and the summary carry the first and last
  bytes of the UID only. To keep full identifiers, pass `--card-identifiers-file` pointing
  outside the checkout; the file is created with mode `0600`. A path inside the checkout is
  refused.

With a card on the reader in `bench` mode nothing reads it. With `--card-message=card` and no
card on the field, the run stops with `no card on the ACR1252 contactless field` before the
board's port is opened.

## Before the next hardware run

- Confirm on the coordinator host that an existing `/tmp/amperstrand-bench.lock` owned by
  another user under `fs.protected_regular = 2` opens read-only, takes `flock`, and records
  the `.holder` sidecar cleanly.
- Confirm that `labgrid-client -p f469-specter-film show` on the real coordinator exports
  either no serial or a set of serials containing `phone-s20`'s serial (if it exports only an
  unrelated board serial, `verify_phone_identity` fails closed with `acquired places disagree on
  device serial`).
- Confirm that the phone's `logcat` accepts `-d -v epoch -T <sssss.mmm>`, keeps each read
  bounded, and decodes non-UTF-8 bytes with replacement instead of stopping the run.
- Confirm on the phone that `adb shell logcat -c` is accepted (exit 0) by the user `adb shell`
  runs as. A refused clear is recorded (`notes.tag_leak_witness.logcat_cleared: false`) and
  does not stop the run: the window is then bounded by the mark alone. Read
  `logcat_cleared_at` and `logcat_mark` of the next run first: a clear accepted and a mark of
  0.0 means the buffer was empty after the clear and the window was read whole, which is
  sound; a clear refused and a mark of 0.0 means the window is the whole, un-cleared buffer.
  `logcat_mark_read` and `logcat_clear_output` hold what the phone answered to both.
- When the window of the next run is silent, read `notes.nfc_logging_flags` of `summary.json`
  and the end of the verdict's reason: they say whether the phone's NFC service was set to log
  anything, which the records of runs 8 to 11 cannot. Before the run, confirm that the three
  reads are answered and not refused (`dumpsys nfc | grep -aiE 'verbos|debug|logcat|logging|mLog'`,
  the named `getprop` loop and the two `settings get`, `logcat -g`): a refusal is recorded in
  `errors`, with what the phone said, and the verdict goes on. A property that does not exist
  on this build answers `<unset>`, not an error; the list of properties read is
  `NFC_LOGGING_PROPERTIES` in `phone.py`, and a property this build has and the list lacks is
  the thing to add to it. `logcat-window.txt` holds the window's lines, for whatever else the
  run asks.
- Read `summary.json` `notes` of the next run first: `stale_tabs_closed`, `nfc_permission_grant`,
  `covering_tabs_closed`, `nfc_service_reader_mode`, `page_before_presentation`. If the grant
  is refused, the run stops before the page is opened; open the page once by hand on that
  address, answer `Allow`, and report the refusal with the Chrome build number.
- Confirm that `adb shell dumpsys nfc | grep -aE 'mEnableReader'` prints `mEnableReader: true`
  while the page holds the reader and `false` while it does not. A sample with
  `nfc_reader_mode: null` means the service printed nothing of the kind: the witness was
  missing, not positive.
- Check the checkout on `--bench-host` named by `--remote-repo-root`, its Node.js version,
  and `scripts/dev/worker.mjs` by hand if the remote checkout changes.
- If a run is killed, the Worker stays up on `--bench-host`. Stop it in that checkout with
  `DEV_ENV=hil-phone npm run dev:stop`, and release any place from the coordinator host by
  hand with `labgrid-client -p <place> release`.
- In `--card-message=card` mode check the three preconditions under *Real cards* first: the
  card's address, the permission for the pinned address, the issuer key in the remote
  checkout's `.dev.vars`. When a run ends without a tap, read `run_stopped` and
  `notes.card_presentation` in `summary.json` first.
