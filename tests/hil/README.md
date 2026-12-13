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
| `card_source.py` | how the card is presented: `operator`, `relay`, or `nucula` (refused) |
| `verdicts.py` | verdict rules and the session that produces them |
| `evidence.py` | per-run evidence directory with redaction |
| `conftest.py` | `--hil` and the bench fixtures |
| `fakes.py` | fake DevTools and status servers, fake executables, decoy-only PATH |
| `defect_injection.py` | mutates a scratch copy and checks that each mutation fails a test |

## Fake suite (no hardware, no network)

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/ -v
```

The suite passes in about 15 seconds with every bench tool replaced by a fake. It covers:

- a busy bench lock skips and names the holder; a busy labgrid place skips, names the holder,
  and gives back the places already taken; the bench lock is verified to be held with this
  session's holder JSON before any `labgrid-client acquire` call and until after every
  `release`;
- a device that reports a different serial than the labgrid place fails closed and releases
  everything; a place that is not reported as held by this session after `acquire` is given
  back and never used;
- the real `test_phone_reader_hold.py` module run end to end under pytest with fake
  `labgrid-client`, `adb` and `node` executables and loopback-only fake Worker and DevTools
  servers, in a subprocess whose `PATH` holds only decoys for the real tools;
- each verdict scenario: held, hold dropped, tag dispatched to another app, tag dispatched to
  Chrome as an intent, no tap;
- the logcat window: lines logged before the tap are never counted, and the buffer is never
  cleared;
- redaction: serials, MAC addresses, and non-loopback IPv4/IPv6 addresses never reach an
  evidence file (loopback addresses stay readable).

The guard has its own test: without `--local-adb` the harness reaches for `ssh`, which must
hit the decoy. Remove the decoys and that test fails.

To check that the tests are not vacuous:

```bash
PYTHONDONTWRITEBYTECODE=1 python3 tests/hil/defect_injection.py
```

It copies `tests/hil` to a scratch directory, applies one code mutation at a time (places
never released, identity mismatch accepted, leak verdict ignoring external dispatch, hardware
tests running without `--hil`, and so on), and requires a test to fail for each. A mutated
copy that cannot be imported does not count as a kill.

## What the fakes cannot prove

The fakes show that the harness takes the bench in the right order, lets go of it in every
failure path, and classifies observations correctly. They say nothing about the real phone,
the real Chrome build, the real Android logcat format on the day, or the real labgrid
coordinator under contention. Those need a hardware run:

- whether Chrome on this phone keeps the reader held for the full window;
- whether the tag dispatch lines on this Android build match the parser (the parser accepts
  `cmp=pkg/class` and `cmp=ComponentInfo{pkg/class}`, and epoch or threadtime timestamps);
- whether the `Start NFC Scan` button and the `Allow` prompt are where the UI dump says;
- real timing: how long after the tap the Worker logs the request.

## Hardware run (by hand, from the coordinator host)

Start the run on the **coordinator host** (the host where `labgrid-client places` works and
where the cross-project bench lock `/tmp/amperstrand-bench.lock` is shared). The defaults run
`labgrid-client` as a local subprocess and reach `adb`, Chrome DevTools, and the local Worker
on `--bench-host` over `ssh -o BatchMode=yes`.

Running a hardware session directly on the phone/small host with `--local-adb --local-site` is
**not supported today**: those switches exist for the fake suite. On the small host,
`/tmp/amperstrand-bench.lock` is not shared with coordinator-host lanes, `labgrid-client` is
invoked locally with no SSH wrapper, `--local-adb` zeroes the Chrome open/permission settle
waits in `test_phone_reader_hold.py`, and `--card-source=relay` always connects over `ssh`.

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
| `--card-source` | `operator` | `operator`, `relay`, or `nucula` |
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
  order in `finally`. A busy lock or place skips with the holder's name; a serial mismatch
  fails, with no override.
- Holds `phone-s20` and `f469-specter-film` for the whole session. The second also covers the
  Specter console place, so other lanes wait for the run to end.
- Never holds the ACR place. With `--card-source=relay` it starts the `boltcard-relay-bridge`
  unit, which takes that place itself for each client session.
- Starts the Worker with `scripts/dev/worker.mjs start` under `DEV_ENV=hil-phone` with
  ephemeral storage, and stops only that. It never deploys.
- Never clears logcat, leaves no file on the phone (`uiautomator dump /dev/tty`), and removes
  the `adb forward` and `adb reverse` entries it created.

Evidence is written under the run directory: `verdicts.jsonl`, `samples.jsonl`,
`logcat-nfc.txt`, `worker-requests.log`, `summary.json`, and `screenshots/`.

## Before the first hardware run

- The harness has not run against real hardware. The checkout on `--bench-host` named by
  `--remote-repo-root`, its Node.js version, and the presence of `scripts/dev/worker.mjs`
  there are unverified. Check them by hand first.
- If a run is killed, the Worker stays up on `--bench-host`. Stop it in that checkout with
  `DEV_ENV=hil-phone npm run dev:stop`, and release any place from the coordinator host by
  hand with `labgrid-client -p <place> release`.
