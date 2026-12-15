#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fsyncSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

const MAX_TAPS = 1000;
const KEY_FILE_MAX_BYTES = 4096;
const OUTPUT_MODE = 0o600;

const KEY_SHAPED_RUN = /(?<![0-9a-f])(?:0x)?[0-9a-f]{32}(?![0-9a-f])/i;
const KEY_LIKE_RUN = /[0-9a-f]{32,}/gi;

const USAGE = `Render the taps a bolt-card-personalised NTAG 424 presents over a range of SDM read
counters. The card model answers the read sequence a phone performs (no card, no reader, no
network), and every rendered tap is verified with the Worker's own primitives, decryptP and
verifyCmac from @ntag424/crypto; the run fails when one does not verify.

A rendered URL written onto a blank NTAG 424 with any NDEF writer (Web NFC on a phone, for one)
makes a static card: real silicon for storage and radio, the signature computed here. The Worker
judges its tap exactly as the tap of a card that signs by itself.

usage: node tools/ntag424/render-taps.mjs --uid <14 hex> --url-base <origin> --issuer-key-file <path> --out <new file>
                                          [--version <n>] [--from <n>] [--count <n>]
  --uid <14 hex>             the card identifier
  --url-base <origin>        scheme and host of the Worker, no path and no trailing slash
  --issuer-key-file <path>   a regular file holding the key and nothing else (32 hex characters),
                             or "-" to read the key from standard input
  --out <new file>           the output file: created with mode 0600, never overwritten, and never
                             inside a git working tree
  --version <n>              key version (default 1)
  --from <n>                 first SDM read counter (default 1)
  --count <n>                taps to render (default 1, at most ${MAX_TAPS})

What it refuses: a key given as an argument, wherever it stands and whatever else is asked for, --help
included (there is no option and no environment variable for it); an output path that exists, lies inside
a git working tree, or is standard output; a tap the Worker's own primitives do not verify. Every refusal
is one line on standard error, exit status 2.

The output holds the tap parameters, which are key material (whoever holds them can present these
taps), and fingerprints of the keys the Worker derives. It is never written to standard output;
standard output carries one summary line.`;

const HINT = " Run with --help for the usage.";

const KEY_AS_ARGUMENT =
  "An argument carries something shaped like an issuer key. The key is read only from a file: put it in a file and pass --issuer-key-file <path>.";

function redact(text) {
  return text.replace(KEY_LIKE_RUN, "[redacted]");
}

function fail(message) {
  process.stderr.write(`${redact(String(message).replace(/\s+/g, " "))}\n`);
  process.exit(2);
}

function shown(err) {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/**
 * Refuses an argument that carries something shaped like an issuer key, wherever it stands. It runs
 * before anything else is looked at, a request for help included: no path leads past it.
 */
function refuseKeyShapedArguments(argv) {
  for (const token of argv) {
    if (KEY_SHAPED_RUN.test(token)) {
      fail(KEY_AS_ARGUMENT);
    }
  }
}

function parseArgs(argv) {
  const opts = {
    uid: null,
    urlBase: null,
    issuerKeyFile: null,
    version: "1",
    from: "1",
    count: "1",
    out: null,
  };
  const fields = new Map([
    ["--uid", "uid"],
    ["--url-base", "urlBase"],
    ["--issuer-key-file", "issuerKeyFile"],
    ["--version", "version"],
    ["--from", "from"],
    ["--count", "count"],
    ["--out", "out"],
  ]);
  for (let i = 0; i < argv.length; i++) {
    const field = fields.get(argv[i]);
    if (field === undefined) {
      fail(`Unknown option or stray argument.${HINT}`);
    }
    if (argv[i + 1] === undefined || fields.has(argv[i + 1])) {
      fail(`An option is missing its value.${HINT}`);
    }
    opts[field] = argv[++i];
  }
  return opts;
}

function wholeNumber(raw, name, min, max) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < min || value > max) {
    fail(`${name} must be a whole number in [${min}, ${max}].`);
  }
  return value;
}

function httpOrigin(raw) {
  const complaint = "--url-base must be an http or https origin: scheme and host, no path and no trailing slash.";
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(complaint);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || raw !== url.origin) {
    fail(complaint);
  }
  return url.origin;
}

function readKeyText(keyFile) {
  if (keyFile === "-") {
    try {
      return readBounded(0);
    } catch {
      return fail("Cannot read the issuer key from standard input.");
    }
  }
  const target = path.resolve(keyFile);
  let info;
  try {
    info = statSync(target);
  } catch (err) {
    return fail(err instanceof Error && err.code === "ENOENT" ? "The issuer key file does not exist." : "Cannot read the issuer key file.");
  }
  if (!info.isFile()) {
    return fail("The issuer key file is not a regular file.");
  }
  let fd;
  try {
    // O_NONBLOCK, so that a pipe put at the path after the look taken above is not waited on but
    // refused below. It changes nothing for a regular file.
    fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch {
    return fail("Cannot open the issuer key file.");
  }
  try {
    // Through the open file, not the path: the two can differ from the moment the path was looked at.
    if (!fstatSync(fd).isFile()) {
      return fail("The issuer key file is not a regular file.");
    }
    return readBounded(fd);
  } catch {
    return fail("Cannot read the issuer key file.");
  } finally {
    closeSync(fd);
  }
}

function readBounded(fd) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(KEY_FILE_MAX_BYTES + 1 - total);
    const read = readSync(fd, chunk, 0, chunk.length);
    if (read === 0) break;
    total += read;
    chunks.push(chunk.subarray(0, read));
    if (total > KEY_FILE_MAX_BYTES) {
      fail("The issuer key input is too large: it must hold one key of 32 hex characters and nothing else.");
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readIssuerKey(keyFile) {
  const what = keyFile === "-" ? "The issuer key read from standard input" : "The issuer key file";
  const key = readKeyText(keyFile).trim().toLowerCase();
  if (key === "") {
    fail(`${what} is empty: it must hold one key of 32 hex characters.`);
  }
  if (!/^[0-9a-f]{32}$/.test(key)) {
    fail(`${what} must hold one key of 32 hex characters and nothing else.`);
  }
  return key;
}

function insideGitTree(target) {
  let dir = path.dirname(target);
  while (!existsSync(dir)) {
    dir = path.dirname(dir);
  }
  dir = realpathSync(dir);
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return false;
    }
    dir = parent;
  }
}

function checkOutputTarget(out) {
  if (out === "-") {
    fail("--out must name a new file: the taps are never written to standard output.");
  }
  const target = path.resolve(out);
  if (insideGitTree(target)) {
    fail(`Refusing to write ${out}: the taps are key material and do not belong inside a git working tree.`);
  }
  if (existsSync(target)) {
    fail(`Refusing to write ${out}: something already stands at that path, and an output file is never overwritten.`);
  }
  return target;
}

function cannotCreate(err) {
  const code = err instanceof Error ? err.code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") return "its directory does not exist.";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "the directory cannot be written.";
  return "the file system refused it.";
}

function writeOutput(out, target, json) {
  const bytes = Buffer.from(json, "utf8");
  let fd;
  try {
    fd = openSync(target, "wx", OUTPUT_MODE);
  } catch (err) {
    if (err instanceof Error && err.code === "EEXIST") {
      fail(`Refusing to write ${out}: something already stands at that path, and an output file is never overwritten.`);
    }
    fail(`Cannot create ${out}: ${cannotCreate(err)}`);
  }
  try {
    fchmodSync(fd, OUTPUT_MODE);
    if ((fstatSync(fd).mode & 0o777) !== OUTPUT_MODE) {
      throw new Error("mode");
    }
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    fsyncSync(fd);
  } catch {
    closeSync(fd);
    let removed = true;
    try {
      unlinkSync(target);
    } catch {
      removed = false;
    }
    fail(
      removed
        ? `Could not write ${out} completely: the partial file was removed.`
        : `Could not write ${out} completely: remove the partial file by hand.`,
    );
  }
  closeSync(fd);
}

async function loadModel() {
  try {
    const { registerTsResolveHook } = await import("./ts-resolve.mjs");
    registerTsResolveHook();
    const [card, client, crypto, lib] = await Promise.all([
      import("./card.ts"),
      import("./client.ts"),
      import("./crypto.ts"),
      import("@ntag424/crypto"),
    ]);
    return {
      Ntag424Card: card.Ntag424Card,
      tapNdefUrl: client.tapNdefUrl,
      bytesToHex: crypto.bytesToHex,
      hexToBytes: crypto.hexToBytes,
      decryptP: lib.decryptP,
      deriveKeysFromHex: lib.deriveKeysFromHex,
      verifyCmac: lib.verifyCmac,
    };
  } catch (err) {
    fail(`Cannot load the card model (Node.js 22.15 or later is required): ${shown(err)}`);
  }
}

function fingerprint(hex) {
  return createHash("sha256").update(hex.toLowerCase()).digest("hex").slice(0, 16);
}

function tapParam(url, name, counter) {
  const value = new URL(url).searchParams.get(name);
  if (value === null || value === "") {
    fail(`Tap ${counter}: the rendered URL carries no ${name}= parameter. Nothing was written.`);
  }
  return value;
}

function renderTaps(model, uid, issuerKey, opts) {
  const card = model.Ntag424Card.boltcard({
    uid,
    issuerKey,
    urlBase: opts.urlBase,
    version: opts.version,
    startCounter: opts.from,
  });
  const keys = model.deriveKeysFromHex(uid, issuerKey, opts.version);
  const uidBytes = model.hexToBytes(uid);
  const k1 = model.hexToBytes(keys.k1);
  const k2 = model.hexToBytes(keys.k2);
  const taps = [];
  for (let i = 0; i < opts.count; i++) {
    const counter = opts.from + i;
    card.resetField();
    const url = model.tapNdefUrl(card);
    const p = tapParam(url, "p", counter);
    const c = tapParam(url, "c", counter);
    const decryption = model.decryptP(p, [k1]);
    if (!decryption.success) {
      fail(`Tap ${counter}: the Worker's decryptP does not open its p. Nothing was written.`);
    }
    const verified =
      model.bytesToHex(decryption.uidBytes) === uid &&
      parseInt(model.bytesToHex(decryption.ctr), 16) === counter &&
      card.getSdmReadCounter() === counter &&
      model.verifyCmac(uidBytes, decryption.ctr, c, k2).cmac_validated;
    if (!verified) {
      fail(`Tap ${counter}: the Worker's primitives do not verify it (UID, counter or CMAC). Nothing was written.`);
    }
    taps.push({ counter, p, c, url });
  }
  return {
    schema: "static-taps/1",
    uid,
    version: opts.version,
    urlBase: opts.urlBase,
    macWindow: "empty",
    keys: Object.fromEntries(["k0", "k1", "k2", "k3", "k4"].map((name) => [name, fingerprint(keys[name])])),
    taps,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  refuseKeyShapedArguments(argv);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const opts = parseArgs(argv);
  if (opts.uid === null || !/^[0-9a-f]{14}$/i.test(opts.uid)) {
    fail(`--uid is required: the 14 hex characters of the card identifier.${HINT}`);
  }
  opts.urlBase = httpOrigin(opts.urlBase ?? "");
  opts.version = wholeNumber(opts.version, "--version", 1, 0xffff);
  opts.from = wholeNumber(opts.from, "--from", 1, 0xffffff);
  opts.count = wholeNumber(opts.count, "--count", 1, MAX_TAPS);
  if (opts.from + opts.count - 1 > 0xffffff) {
    fail("The last counter does not fit in the 24-bit SDM read counter.");
  }
  if (opts.issuerKeyFile === null) {
    fail("No issuer key file: pass --issuer-key-file <path>, or - to read the key from standard input.");
  }
  if (opts.out === null) {
    fail("--out is required: the taps are key material and are written only to a new file.");
  }
  const target = checkOutputTarget(opts.out);
  const uid = opts.uid.toLowerCase();
  const model = await loadModel();
  const issuerKey = readIssuerKey(opts.issuerKeyFile);
  const report = renderTaps(model, uid, issuerKey, opts);
  writeOutput(opts.out, target, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ out: redact(opts.out), uid: report.uid, version: report.version, taps: report.taps.length })}\n`);
}

process.stdout.on("error", () => {
  fail("Cannot write the summary line to standard output.");
});

try {
  await main();
} catch (err) {
  fail(`Could not render the taps: ${shown(err)}`);
}
