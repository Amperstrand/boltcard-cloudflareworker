# Phone-as-reader bench harness (`tests/hil/`)

A lockable, reusable harness for the Web NFC test that uses a phone as the reader: Chrome on
the bench phone holds the NFC reader, a card is presented, and the harness records three
verdicts. Python 3.12 and pytest only. `labgrid-client`, `adb`, `ssh` and `node` are run as
subprocesses; nothing here imports the labgrid Python API or talks to a Cloudflare deploy.

Hardware tests are **skipped by default** and run **by hand only**. Nothing in `.github/`
invokes them.

## The three verdicts

One bench session (`tests/hil/test_phone_reader_hold.py`, marked `hil`) produces three
verdicts. Each is `pass`, `fail`, or `inconclusive` with a reason and the evidence behind it.

| Verdict | Question | `pass` when |
|---|---|---|
| `reader_hold` | Does the page keep the Web NFC reader held? | every sample in the hold window shows the page visible, NDEF reader present, permission granted, hold state on, and Chrome in the foreground |
| `tap_to_origin` | Did the card tap reach the local Worker from the page's own reader? | the page reports a tag read and the Worker request log gains a card submission |
| `tag_leak` | Did the tag go anywhere it should not? | a tap was observed and Android logged no tag dispatch at all in the tap window |

`tag_leak` is `fail` when Android dispatched the tag to another app, when it dispatched the
tag to Chrome as an intent (the page did not hold the reader), or when the foreground left
Chrome with no dispatch line to explain it. It is `inconclusive`, never `pass`, when nothing
observed a tap: a card that was never presented proves nothing about leaks.

## Layout

| File | Role |
|---|---|
| `bench.py` | bench lock (`flock`, non-blocking), labgrid places, device identity probe |
| `phone.py` | `Phone` over a transport: screen state, Chrome, CDP page state, UI taps, logcat |
| `site.py` | local Worker on a loopback port through `scripts/dev/worker.mjs`, `adb reverse` |
| `card_source.py` | how the card is presented: `operator`, `relay`, or `nucula` (the factory) |
| `card_source_nucula.py` | the Nucula board as the tag: one serial console session over `ssh` |
| `card_source_acr.py` | read-only reader of the real card through the bench's ACR1252 |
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
  Chrome as an intent, no tap;
- the logcat window: reads are bounded on the phone with `-T <mark>` (or a bounded tail when
  unmarked), lines at or before the mark are never counted, the buffer is never cleared, and
  text `adb` reads decode with UTF-8 replacement while binary reads (`screencap -p`) stay
  byte-exact;
- redaction: card tap parameters (`p=`, `c=`), serials, MAC addresses, and non-loopback
  IPv4/IPv6 addresses never reach an evidence file (loopback addresses stay readable);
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
redacted, card APDU allow-list disabled, and so on), and requires a test to fail for each. A
mutated copy that cannot be imported does not count as a kill.

## What the fakes cannot prove

The fakes show that the harness takes the bench in the right order, lets go of it in every
failure path, and classifies observations correctly. They say nothing about the real phone,
the real Chrome build, the real Android logcat format on the day, or the real labgrid
coordinator under contention. Those need a hardware run:

- whether Chrome on this phone keeps the reader held for the full window;
- whether the tag dispatch lines on this Android build match the parser (the parser accepts
  `cmp=pkg/class` and `cmp=ComponentInfo{pkg/class}`, and epoch or threadtime timestamps);
- whether the `Start NFC Scan` button and the `Allow` prompt are where the UI dump says;
- real timing: how long after the tap the Worker logs the request;
- the board: that the real console echoes and answers as the fake does, that the prompt
  comes up within the settle and probe windows, that `nfc url` / `nfc ndef` make the phone's
  Chrome read the tag, and that the open really resets the board;
- the real card: that its stored message is read back over ISO-DEP, byte for byte. The fake
  proves the command sequence and the parsing, not the card's answer. The read path is the
  one `scripts/pcscd-bridge.py` reads a card with (the same design as the boltwipe driver; no
  code was copied). It has not been run against the real card for this change.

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
| `--worker-port` | 0 (auto) | loopback port of the local Worker; the dev script picks one |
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
- Never clears logcat, bounds `read_logcat_since` on the device with `logcat -d -v epoch -T <mark>`
  (or `-T 500` when unmarked) while decoding text `adb` output with UTF-8 replacement (keeping
  binary `screencap -p` byte-exact), leaves no file on the phone (`uiautomator dump /dev/tty`),
  and removes the `adb forward` and `adb reverse` entries it created.

Evidence is written under the run directory: `verdicts.jsonl`, `samples.jsonl`,
`logcat-nfc.txt`, `worker-requests.log`, `summary.json`, `screenshots/`, and, with the board
as the card source, `nucula-console.txt` (every line the console printed, seconds since the
open in the first column; card data, MACs and the board's serial are masked, command echoes
are replaced by `<command echo redacted>`). `summary.json` names the card source, the
presentation the board confirmed (`notes.card_presentation`), and the trace file
(`artifacts.card_source_trace`).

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
   (`card` mode, after reading the stored message again), and takes the board's
   `presenting ...` line as the only confirmation. `error:` stops the run; `usage:` means the
   board's firmware has no presentation verb and stops the run saying so.
7. At the end sends `nfc stop`, closes the console, and gives the board's place back.

The console-holder check scans `/proc/*/fd` on the bench host and needs the `root` ssh user
it runs as by default. Under another user it reports no holder, and the open then fails with
the device's own "Device or resource busy" error. The board host needs `pyserial` for the
Python named by `--python-bin`; `card` mode also needs `pyscard` there.

The bench address carries a synthetic signature, so the Worker is expected to reject the
login; `tap_to_origin` asks only that the page read the tag and the Worker logged the card
request.

**The real card is only read.** The card message mode reads the stored message of the card
lying on the ACR1252 contactless field. The reader selects the NDEF application, the capability container and the NDEF file over ISO-DEP, then
reads the NDEF file with READ BINARY in chunks of at most 16 bytes, after the two-byte
message length. The identifier is the UID in the card's GET VERSION answer. That is the read
path of the boltwipe driver (design only; no code was copied) and of this repository's
`scripts/pcscd-bridge.py`. The bench card is an NTAG 424 DNA in Type 4 Tag configuration.
Two other read forms were tried were tried by hand on this reader and are not sent: the direct
passthrough with a reader-to-tag prefix, and the block read by page. The stored-message read
itself can only be proved on hardware: the fakes prove the command sequence, the allow-list
and the parsing, not the card's answer.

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
- Check the checkout on `--bench-host` named by `--remote-repo-root`, its Node.js version,
  and `scripts/dev/worker.mjs` by hand if the remote checkout changes.
- If a run is killed, the Worker stays up on `--bench-host`. Stop it in that checkout with
  `DEV_ENV=hil-phone npm run dev:stop`, and release any place from the coordinator host by
  hand with `labgrid-client -p <place> release`.
- In `--card-message=card` mode the stored message of the real card has not been read back on
  hardware yet: check `pyscard` and the read path by hand first.
