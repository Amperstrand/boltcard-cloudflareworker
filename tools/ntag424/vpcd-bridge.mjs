#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { registerTsResolveHook } from "./ts-resolve.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

registerTsResolveHook();

const { Ntag424Card } = await import("./card.ts");
const { bytesToHex, hexToBytes } = await import("./crypto.ts");
const { buildBoltcardUrlTemplate, computeBoltcardSdmOffsets } = await import("./ndef.ts");

function parseArgs(argv) {
  const opts = {
    uid: "04A39493CC8680",
    issuerKey: "00000000000000000000000000000001",
    urlBase: "http://127.0.0.1:8908",
    version: 1,
    startCounter: 1,
    fresh: false,
    macInputOffset: "empty",
    stateFile: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--uid" && next) {
      opts.uid = next;
      i++;
    } else if (arg === "--issuer-key" && next) {
      opts.issuerKey = next;
      i++;
    } else if (arg === "--url-base" && next) {
      opts.urlBase = next;
      i++;
    } else if (arg === "--version" && next) {
      opts.version = Number(next);
      i++;
    } else if (arg === "--start-counter" && next) {
      opts.startCounter = Number(next);
      i++;
    } else if (arg === "--fresh") {
      opts.fresh = true;
    } else if (arg === "--mac-input-offset" && next) {
      opts.macInputOffset = next === "empty" ? "empty" : Number(next);
      i++;
    } else if (arg === "--state-file" && next) {
      opts.stateFile = next;
      i++;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

let card;
if (opts.stateFile && existsSync(opts.stateFile)) {
  card = Ntag424Card.fromJSON(readFileSync(opts.stateFile, "utf-8"));
} else if (opts.fresh) {
  card = Ntag424Card.factory({ uid: opts.uid });
} else {
  const resolvedMacInputOffset =
    opts.macInputOffset === "empty"
      ? computeBoltcardSdmOffsets(buildBoltcardUrlTemplate(opts.urlBase)).macOffset
      : opts.macInputOffset;
  card = Ntag424Card.boltcard({
    uid: opts.uid,
    issuerKey: opts.issuerKey,
    urlBase: opts.urlBase,
    version: opts.version,
    startCounter: opts.startCounter,
    macInputOffset: resolvedMacInputOffset,
  });
}

function saveState(targetPath) {
  if (!targetPath) return;
  mkdirSync(path.dirname(path.resolve(targetPath)), { recursive: true });
  writeFileSync(targetPath, JSON.stringify(card.toJSON(), null, 2) + "\n", "utf-8");
}

if (opts.stateFile && !existsSync(opts.stateFile)) {
  saveState(opts.stateFile);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    if (req.op === "apdu") {
      const resp = card.transceive(hexToBytes(req.hex));
      if (opts.stateFile) saveState(opts.stateFile);
      process.stdout.write(JSON.stringify({ ok: true, hex: bytesToHex(resp).toUpperCase() }) + "\n");
      return;
    }
    if (req.op === "reset") {
      card.resetField();
      process.stdout.write(JSON.stringify({ ok: true }) + "\n");
      return;
    }
    if (req.op === "uid") {
      process.stdout.write(
        JSON.stringify({ ok: true, hex: bytesToHex(card.getAnticollisionUid()).toUpperCase() }) + "\n",
      );
      return;
    }
    if (req.op === "state") {
      process.stdout.write(JSON.stringify({ ok: true, state: card.toJSON() }) + "\n");
      return;
    }
    if (req.op === "save") {
      saveState(req.path || opts.stateFile);
      process.stdout.write(JSON.stringify({ ok: true }) + "\n");
      return;
    }
    process.stdout.write(JSON.stringify({ ok: false, error: `Unknown op: ${String(req.op)}` }) + "\n");
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) + "\n",
    );
  }
});

rl.on("close", () => {
  if (opts.stateFile) saveState(opts.stateFile);
});
