# HIL end-to-end tests on the HP job VM — the wiring, and what each side owes

Recorded 2026-12-30 (lane `boltcard-handover-merge`, amperstrand-ops #641). The owner's word:
get the end-to-end tests back onto a self-hosted runner in an ephemeral VM, with the hardware —
virtual or real — locked through labgrid. This file is the repository's side of that: what the
workflow asks for, what exists on the HP today, and the order the missing pieces land in. The
HP's own records are the authority on its side: `Amperstrand/amperstrand-ops`
`docs/CI-RUNNER-POLICY.md`, `docs/HP-HARDWARE-CLOUD.md`, `docs/PER-HOST-LABGRID.md`,
`docs/HIL-LOOP.md`; `Amperstrand/kali-live-headless` `docs/ci-jobvm.md` (§7 the kinds and labels,
§10 the labgrid broker, a design); `Amperstrand/conwrt-bench` `tools/ci-broker/README.md` and
`docs/labgrid-coordination.md`.

## 1. The shape

One workflow, `.github/workflows/ci-hil.yml`, reached by hand only, judging no pull request:

| Job | Card | Reader | Runs on | Needs from the HP |
|---|---|---|---|---|
| `virtual-card` | the virtual NTAG 424 of `tools/vpcsc/` behind a lane-private pcscd | the unmodified bridge, `scripts/pcscd-bridge.py`; a local Worker | `[self-hosted, ci-jobvm, node-nfc]` | a kind with Node 22, pnpm, pcscd, libpcsclite, the vpcd driver (`libifdvpcd.so`), `virtualsmartcard`, `python3-venv`; and a way to start pcscd without root |
| `phone-as-reader` | the Nucula board (`--card-source=nucula`) or a real card on the ACR1252 (`--card-message=card`, read only) | Chrome on the bench phone holds the Web NFC reader; `tests/hil/` judges | `[self-hosted, ci-jobvm, node-nfc, hw-<place>]`, environment `hardware-lab` | the §10 broker: the lease held outside the VM, one socket per lent resource, the lease lasting the VM's life |

A job that finds a capability its VM lacks says which one and ends as skipped, the way the hosted
`vpcsc-roundtrip` job does. A job that could not observe what it was asked to prove never ends
green. Nothing in the workflow posts a comment or a verdict: the evidence is an artifact and the
run's status is the report.

## 2. What exists (checked 2026-12-30 04:15Z)

- **The job-VM runner works** for private Rust and Python repositories (`rust`, `python`, `go`
  kinds; a root watcher on the HP polls GitHub per repository and starts one QEMU/KVM VM per
  job). A job VM has no sudo, no route to the host, the LAN or the labgrid coordinator, and reaches
  PyPI only through an allowlisted egress proxy. There is no reusable workflow: each repository
  writes its own job.
- **This repository is public.** The runner policy covers public repositories only for a push to
  the default branch and only by a per-repository word of the owner; a scheduled job on a public
  repository, and any hardware or labgrid lane, are covered by no word yet. The owner's word of
  2026-12-30 asks for this wiring; the policy text has not been changed to say so.
- **Labgrid from a job VM is not reachable, by construction.** `amperstrand-ops/jobvm.py` refuses a
  manifest that names a place, and `ci-jobvm.md` §10 is a design, not built: a broker outside the
  CI namespace would hold the lease and lend the VM one socket per resource. The HP's own
  coordinator (D-78, `10.0.2.2:20408` from a VM) is decided and not listening yet (WP-01,
  amperstrand-ops #566); the hardened combined host is D-79 (WP-03, #568). The coordinator has no
  client authentication and anyone on its port can release anyone's place, which is why the VM
  never gets that address.
- **No kind carries Android, NFC or hardware.** The emulator place `android-emulator` and the bench
  phone place `android-test` exist on ai-legion only, and no CI uses them. Whether the HP can nest
  KVM for an in-VM emulator is not stated anywhere.
- **The virtualized NTAG 424 exists here** (`tools/vpcsc/`, a vertical round trip card → pcscd →
  bridge → Worker, run nightly on GitHub's own runners) and in `cashu-nfc-matrix`
  (`bench/vpicc/`). On the HP it would be a new `kali-live-headless` profile (charter K2b).
- **The phone harness exists and ran on hardware** (`tests/hil/`, runs 7 to 11, 2026-12-14/15):
  it takes the bench lock and the labgrid places by itself from the coordinator host, runs the
  Worker on the bench host over `ssh`, and reaches `adb` and Chrome DevTools there. That is the
  piece a job VM cannot do as it stands: it has no route to the bench host.

## 3. What each side owes, in the order that unblocks the next

1. **The HP: a `node-nfc` kind** (`kali-live-headless`, charter K2b) with the packages of §1, and
   this repository on the watcher's list (the owner's per-repository word; it is public).
2. **This repository: a userspace start for the lane-private pcscd.** `tools/vpcsc/up.sh` starts
   pcscd through `systemd-run` as root or with passwordless sudo; a job VM has neither. The owed
   change is a start as the job's own user (`pcscd --foreground --disable-polkit -c <conf>` on a
   socket inside the checkout, the vpcd driver opening its TCP port), with `tests/vpcsc/` holding
   it and the hosted job unchanged. Until then `virtual-card` ends as skipped, naming this.
3. **The HP: the §10 broker and the coordinator** (WP-01, WP-03; the virtual-card pilot of
   amperstrand-ops #631, which is virtual-first and adds no physical access). The broker sets
   `LABGRID_LEASE_SOCKETS` in the job's environment, one socket per lent resource, and the lease
   ends with the VM. The label `hw-<place>` asks for a place; the `hardware-lab` environment's
   required reviewer admits each run.
4. **This repository: the harness serving the Worker inside the job VM.** `tests/hil/` must run
   the Worker locally (`--local-site`, which today is a fake-suite switch) and reach the phone's
   `adb` and the board's console through the lent sockets instead of `ssh` to a bench host. The
   bench lock `/tmp/amperstrand-bench.lock` is not shared with a job VM: the lease is the lock.
5. **Android in the VM: a decision before any work.** An emulator without the host's NFC has no
   tag to read, so it cannot stand in for the phone in `phone-as-reader`; it could run a wallet
   application against the Worker while `tools/vpcsc` presents the card, which is a different test
   from the one `tests/hil/` makes. Nested KVM on the HP, a golden AVD, and which test the emulator
   is for, are the owner's call (decision item on amperstrand-ops #291).

## 4. What stays true whatever the runner

- No card is written from CI. The harness presents a tag from the board or reads a real card; the
  write tiers stay on `ci-hardware.yml`, by hand, behind their `I_AUTHORIZE_CARD_WRITES` guard.
- A labgrid place is taken under a signed identity (`<repo>#<issue>~est=…~<slug>`), held for the
  life of the lease and released with it; a busy place skips the run and names the holder.
- The run is manual-only until its first green on the HP; a schedule is a separate change, and for
  a public repository it needs the owner's word first.
- Evidence is masked as every `tests/hil/` run is (card data, MACs and serials); a screenshot is
  taken only with the page's card data hidden.

## 5. How to probe the HP

Dispatch `CI Tier 4b: HIL e2e on the HP job VM (Manual Only)` with `tier=virtual-card` once the
`node-nfc` kind exists. A dispatch before that queues until it is cancelled: no runner carries the
label. The artifact `hil-virtual-card-<run>` holds `capability.json` (what the VM lacked, or the
transcript and the report of the round trip).
