#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import readline from "node:readline";

const KEY_FILE_MAX_BYTES = 4096;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_UID = "04A39493CC8680";
const DEFAULT_URL_BASE = "http://127.0.0.1:8908";

const KEY_SHAPED_RUN = /(?<![0-9a-f])(?:0x)?[0-9a-f]{32}(?![0-9a-f])/i;
const KEY_LIKE_RUN = /[0-9a-f]{32,}/gi;

const USAGE = `Serve the NTAG 424 DNA card model over JSON lines: standard input carries one request per
line and standard output one answer per request. It is what tools/vpcsc/virtual_ntag424.py talks to
behind vpcd, and what a test may talk to directly. No card, no reader and no network are touched.

usage: node tools/ntag424/vpcd-bridge.mjs [--uid <14 hex>] [--url-base <origin>] [--issuer-key-file <path>]
                                     [--version <n>] [--start-counter <n>] [--mac-input-offset <empty|n>]
                                     [--fresh] [--state-file <path>]
  --uid <14 hex>                 the card identifier (default ${DEFAULT_UID})
  --url-base <origin>            scheme, host and port of the Worker the card's URL points to
                                 (default ${DEFAULT_URL_BASE})
  --issuer-key-file <path>       a regular file that holds the key and nothing else (32 hex
                                 characters), open to its owner alone (mode 0600) and not a
                                 symbolic link; required unless --fresh is given or --state-file
                                 names a file that exists
  --version <n>                  key version (default 1)
  --start-counter <n>            first SDM read counter (default 1)
  --mac-input-offset <empty|n>   SDM MAC input window: empty (the default, a standard Bolt Card)
                                 or a byte offset
  --fresh                        a factory-fresh card with blank keys, instead of one personalised
                                 as a bolt card from the issuer key
  --state-file <path>            the card's durable state: read when the file exists, written after
                                 every apdu request and at the end; the bridge creates it with mode
                                 0600 and closes an existing one to that mode

Requests: {"op":"apdu","hex":"<command APDU>"} is answered {"ok":true,"hex":"<response>"}; "reset",
"uid", "state" and "save" (with "path") are the housekeeping requests. A request the card or the
bridge cannot serve is answered {"ok":false,"error":"..."} on standard output.

The issuer key is read only from the file named by --issuer-key-file. No option takes it, no
environment variable is looked at, and there is no built-in key. Standard input is the command
channel, so the key cannot be given there: put it in a file. An argument that carries something
shaped like a key is refused without being echoed, wherever it stands and whatever else is asked
for, --help included; and so is anything else the bridge cannot start with: one line on standard
error, exit status 2, nothing on standard output, no file written.

Nothing the bridge writes to standard output or standard error carries the issuer key or a card
key: the answer to "state" names the card's keys by fingerprint. The state file does hold them,
since it is what restores the card: keep it where only its owner can read it. A state file the
bridge cannot load is refused in a line that quotes nothing from it.`;

const HINT = " Run with --help for the usage.";

const KEY_AS_ARGUMENT =
  "An argument carries something shaped like an issuer key. The key is read only from a file: put it in a file and pass --issuer-key-file <path>.";

const SYMBOLIC_LINK =
  "The issuer key file is a symbolic link: the key is read only from a regular file, and a link can be made to point anywhere.";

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
    startCounter: "1",
    macInputOffset: null,
    fresh: false,
    stateFile: null,
  };
  const fields = new Map([
    ["--uid", "uid"],
    ["--url-base", "urlBase"],
    ["--issuer-key-file", "issuerKeyFile"],
    ["--version", "version"],
    ["--start-counter", "startCounter"],
    ["--mac-input-offset", "macInputOffset"],
    ["--state-file", "stateFile"],
  ]);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--fresh") {
      opts.fresh = true;
      continue;
    }
    const field = fields.get(argv[i]);
    if (field === undefined) {
      fail(`Unknown option or stray argument.${HINT}`);
    }
    if (argv[i + 1] === undefined || fields.has(argv[i + 1]) || argv[i + 1] === "--fresh") {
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
  const target = path.resolve(keyFile);
  try {
    // Through a link, so that a link which points nowhere counts as a missing file.
    statSync(target);
  } catch (err) {
    fail(err instanceof Error && err.code === "ENOENT" ? "The issuer key file does not exist." : "Cannot read the issuer key file.");
  }
  let fd;
  try {
    // O_NOFOLLOW refuses a symbolic link at the moment the file is opened: what is read is never
    // what a link points at, whoever put the link there and whenever.
    // O_NONBLOCK keeps the open from waiting: a pipe at the path would hold the bridge there until
    // a writer appears, with no output and no exit. It changes nothing for a regular file.
    fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    if (err instanceof Error && err.code === "ELOOP") {
      fail(SYMBOLIC_LINK);
    }
    fail("Cannot open the issuer key file.");
  }
  let text;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      fail("The issuer key file is not a regular file.");
    }
    // Taken from the file itself, so that it holds whoever runs the bridge: 0600, 0400 and 0700
    // pass; any access for group or others does not.
    if ((opened.mode & 0o077) !== 0) {
      fail(
        `The issuer key file is open to others (mode ${(opened.mode & 0o777).toString(8).padStart(3, "0")}): ` +
          "it must be readable by its owner alone, as mode 0600 is.",
      );
    }
    text = readBounded(fd);
  } catch {
    fail("Cannot read the issuer key file.");
  } finally {
    closeSync(fd);
  }
  const key = text.trim().toLowerCase();
  if (key === "") {
    fail("The issuer key file is empty: it must hold one key of 32 hex characters.");
  }
  if (!/^[0-9a-f]{32}$/.test(key)) {
    fail("The issuer key file must hold one key of 32 hex characters and nothing else.");
  }
  return key;
}

function fingerprint(hex) {
  return createHash("sha256").update(hex.toLowerCase()).digest("hex").slice(0, 16);
}

/** Writes the card's state, keys included, to a file its owner alone can read. */
function saveState(targetPath, card) {
  const target = path.resolve(targetPath);
  mkdirSync(path.dirname(target), { recursive: true });
  const bytes = Buffer.from(JSON.stringify(card.toJSON(), null, 2) + "\n", "utf-8");
  const fd = openSync(target, "w", PRIVATE_FILE_MODE);
  try {
    if ((fstatSync(fd).mode & 0o777) !== PRIVATE_FILE_MODE) {
      fchmodSync(fd, PRIVATE_FILE_MODE);
    }
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
  } finally {
    closeSync(fd);
  }
}

/** The text of the state file, opened as the key file is: without waiting for a writer, and checked through what was opened. */
function readStateText(stateFile) {
  let fd;
  try {
    fd = openSync(path.resolve(stateFile), fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch (err) {
    return fail(err instanceof Error && err.code === "ENOENT" ? "The state file does not exist." : "Cannot open the state file.");
  }
  let text;
  let complaint = "The state file is not a regular file.";
  try {
    if (fstatSync(fd).isFile()) {
      text = readFileSync(fd, "utf-8");
      complaint = undefined;
    }
  } catch {
    complaint = "Cannot read the state file.";
  } finally {
    closeSync(fd);
  }
  if (complaint !== undefined) fail(complaint);
  return text;
}

async function loadModel() {
  try {
    const { registerTsResolveHook } = await import("./ts-resolve.mjs");
    registerTsResolveHook();
    const [card, crypto] = await Promise.all([import("./card.ts"), import("./crypto.ts")]);
    return { Ntag424Card: card.Ntag424Card, bytesToHex: crypto.bytesToHex, hexToBytes: crypto.hexToBytes };
  } catch (err) {
    fail(`Cannot load the card model (Node.js 22.18 or later is required): ${shown(err)}`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  refuseKeyShapedArguments(argv);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const opts = parseArgs(argv);
  const version = wholeNumber(opts.version, "--version", 1, 0xffff);
  const startCounter = wholeNumber(opts.startCounter, "--start-counter", 1, 0xffffff);
  const macInputOffset =
    opts.macInputOffset === null || opts.macInputOffset === "empty"
      ? "empty"
      : wholeNumber(opts.macInputOffset, "--mac-input-offset", 0, 0xffff);

  const model = await loadModel();
  const uid = opts.uid ?? DEFAULT_UID;
  const restore = opts.stateFile !== null && existsSync(opts.stateFile);

  let card;
  if (restore) {
    const text = readStateText(opts.stateFile);
    let state;
    try {
      // Parsed here and not by the model's loader: a JSON parser's own message quotes the start of
      // what it could not read, and a key file named here by mistake begins with the key.
      state = JSON.parse(text);
    } catch {
      fail("The state file is not JSON: it is not a card state this bridge wrote, and nothing of it is repeated here.");
    }
    try {
      card = model.Ntag424Card.fromJSON(state);
    } catch {
      // The model's messages name what the file holds, field by field.
      fail(
        "The state file is not a card state this model can load: it was not written by this bridge, or it is damaged, " +
          "or it comes from another version of the model. Nothing of it is repeated here.",
      );
    }
  } else if (opts.fresh) {
    try {
      card = model.Ntag424Card.factory({ uid });
    } catch (err) {
      fail(`Cannot build the card: ${shown(err)}`);
    }
  } else {
    if (opts.issuerKeyFile === null) {
      fail("No issuer key file: pass --issuer-key-file <path>.");
    }
    try {
      card = model.Ntag424Card.boltcard({
        uid,
        issuerKey: readIssuerKey(opts.issuerKeyFile),
        urlBase: opts.urlBase ?? DEFAULT_URL_BASE,
        version,
        startCounter,
        macInputOffset,
      });
    } catch (err) {
      fail(`Cannot build the card: ${shown(err)}`);
    }
  }

  if (opts.stateFile !== null && !restore) {
    try {
      saveState(opts.stateFile, card);
    } catch (err) {
      fail(`Cannot write the state file: ${shown(err)}`);
    }
  }

  const answer = (payload) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      answer({ ok: false, error: redact(shown(err)) });
      return;
    }
    try {
      if (req.op === "apdu") {
        const resp = card.transceive(model.hexToBytes(req.hex));
        if (opts.stateFile) saveState(opts.stateFile, card);
        answer({ ok: true, hex: model.bytesToHex(resp).toUpperCase() });
        return;
      }
      if (req.op === "reset") {
        card.resetField();
        answer({ ok: true });
        return;
      }
      if (req.op === "uid") {
        answer({ ok: true, hex: model.bytesToHex(card.getAnticollisionUid()).toUpperCase() });
        return;
      }
      if (req.op === "state") {
        // The card's keys stay in the card and in its state file: the answer names them by fingerprint.
        const { keysHex, ...state } = card.toJSON();
        state.keyFingerprints = keysHex.map(fingerprint);
        answer({ ok: true, state });
        return;
      }
      if (req.op === "save") {
        saveState(req.path || opts.stateFile, card);
        answer({ ok: true });
        return;
      }
      answer({ ok: false, error: redact(`Unknown op: ${String(req.op)}`) });
    } catch (err) {
      answer({ ok: false, error: redact(shown(err)) });
    }
  });

  rl.on("close", () => {
    if (!opts.stateFile) return;
    try {
      saveState(opts.stateFile, card);
    } catch (err) {
      fail(`Cannot write the state file: ${shown(err)}`);
    }
  });
}

// Whoever reads the bridge's output is gone: one line, not the stack trace of an unhandled error.
process.stdout.on("error", () => {
  process.stderr.write("Cannot write to standard output: the process that started the bridge no longer reads it.\n");
  process.exit(2);
});

await main();
