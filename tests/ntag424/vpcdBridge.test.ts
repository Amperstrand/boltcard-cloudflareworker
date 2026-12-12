import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deriveKeysFromHex } from "@ntag424/crypto";
import { handleRequest } from "../../index.js";
import { buildCardTestEnv } from "../testHelpers.js";
import {
  ACCESS_FREE,
  ACCESS_NEVER,
  DF_NAME_APP,
  FID_CC,
  FID_NDEF,
  SW_ISO_OK,
  authenticateEv2First,
  buildBoltcardUrlTemplate,
  buildChangeFileSettingsPayload,
  buildIsoReadBinary,
  buildIsoSelectByAid,
  buildIsoSelectFile,
  bytesToHex,
  changeFileSettings,
  changeKey,
  computeBoltcardSdmOffsets,
  extractNdefUriFromFile,
  hexToBytes,
  splitResponse,
  writeData,
} from "../../tools/ntag424/index.js";

const REPO_ROOT = path.resolve(".");
const BRIDGE_PATH = path.join(REPO_ROOT, "tools", "ntag424", "vpcd-bridge.mjs");

const SYNTHETIC_UID = "04b10000000001";
const SYNTHETIC_ISSUER_KEY = "00000000000000000000000000000001";
const WORKER_ORIGIN = "https://boltcard.example";
const ZEROS = new Uint8Array(16);

interface BridgeRpcResponse {
  ok: boolean;
  hex?: string;
  error?: string;
  state?: unknown;
}

interface SpawnedBridge {
  stdin: { write(data: string): void; end(): void };
  stdout: {
    on(event: "data", cb: (chunk: Uint8Array | string) => void): void;
    on(event: "end", cb: () => void): void;
  };
  exitCode: number | null;
  kill(signal?: string): void;
  once(event: "exit", cb: () => void): void;
}

class BridgeClient {
  private proc: SpawnedBridge;
  private buffer = "";
  private lineQueue: string[] = [];
  private waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
  private closed = false;

  constructor(args: string[]) {
    this.proc = spawn("node", [BRIDGE_PATH, ...args], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    }) as unknown as SpawnedBridge;
    this.proc.stdout.on("data", (chunk: Uint8Array | string) => {
      this.buffer += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        const waiter = this.waiters.shift();
        if (waiter) {
          waiter.resolve(line);
        } else {
          this.lineQueue.push(line);
        }
        idx = this.buffer.indexOf("\n");
      }
    });
    this.proc.stdout.on("end", () => {
      this.closed = true;
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(new Error("Bridge stdout closed"));
      }
    });
  }

  private nextLine(): Promise<string> {
    const queued = this.lineQueue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error("Bridge already closed"));
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async rpc(req: Record<string, unknown>): Promise<BridgeRpcResponse> {
    this.proc.stdin.write(JSON.stringify(req) + "\n");
    const line = await this.nextLine();
    return JSON.parse(line) as BridgeRpcResponse;
  }

  async apdu(cmd: Uint8Array): Promise<Uint8Array> {
    const res = await this.rpc({ op: "apdu", hex: bytesToHex(cmd).toUpperCase() });
    if (!res.ok || !res.hex) {
      throw new Error(`Bridge APDU failed: ${res.error ?? "missing hex"}`);
    }
    return hexToBytes(res.hex);
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolve();
      }, 3000);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

async function readNdefUrlOverBridge(bridge: BridgeClient): Promise<string> {
  expect(splitResponse(await bridge.apdu(buildIsoSelectByAid(DF_NAME_APP, 0x0c))).sw).toBe(SW_ISO_OK);
  expect(splitResponse(await bridge.apdu(buildIsoSelectFile(FID_CC))).sw).toBe(SW_ISO_OK);
  const ccLenResp = splitResponse(await bridge.apdu(buildIsoReadBinary(0, 2)));
  expect(ccLenResp.sw).toBe(SW_ISO_OK);
  const ccLen = ((ccLenResp.data[0] ?? 0) << 8) | (ccLenResp.data[1] ?? 0);
  const ccBodyResp = splitResponse(await bridge.apdu(buildIsoReadBinary(2, ccLen - 2)));
  expect(ccBodyResp.sw).toBe(SW_ISO_OK);
  const cc = new Uint8Array(ccLen);
  cc.set(ccLenResp.data, 0);
  cc.set(ccBodyResp.data, 2);
  expect(cc[7]).toBe(0x04);
  expect(((cc[9] ?? 0) << 8) | (cc[10] ?? 0)).toBe(FID_NDEF);

  expect(splitResponse(await bridge.apdu(buildIsoSelectFile(FID_NDEF))).sw).toBe(SW_ISO_OK);
  const nlenResp = splitResponse(await bridge.apdu(buildIsoReadBinary(0, 2)));
  expect(nlenResp.sw).toBe(SW_ISO_OK);
  const nlen = ((nlenResp.data[0] ?? 0) << 8) | (nlenResp.data[1] ?? 0);
  const msgResp = splitResponse(await bridge.apdu(buildIsoReadBinary(2, nlen)));
  expect(msgResp.sw).toBe(SW_ISO_OK);

  const ndefFile = new Uint8Array(2 + nlen);
  ndefFile.set(nlenResp.data, 0);
  ndefFile.set(msgResp.data, 2);
  const url = extractNdefUriFromFile(ndefFile);
  if (!url) throw new Error("Failed to decode NDEF URI");
  return url;
}

describe("vpcd-bridge.mjs JSON-lines transport", () => {
  it("serves pre-personalised boltcard taps accepted by the Worker and rotates counters", async () => {
    const bridge = new BridgeClient([
      "--uid",
      SYNTHETIC_UID.toUpperCase(),
      "--issuer-key",
      SYNTHETIC_ISSUER_KEY,
      "--url-base",
      WORKER_ORIGIN,
    ]);
    try {
      const uidRes = await bridge.rpc({ op: "uid" });
      expect(uidRes.ok).toBe(true);
      expect(uidRes.hex).toBe(SYNTHETIC_UID.toUpperCase());

      const initState = await bridge.rpc({ op: "state" });
      expect(initState.ok).toBe(true);
      const initSdm = (initState.state as { files: Array<{ sdm: { macInputOffset: number; macOffset: number } }> })
        .files[1]?.sdm;
      expect(initSdm?.macInputOffset).toBe(initSdm?.macOffset);

      const badOp = await bridge.rpc({ op: "does_not_exist" });
      expect(badOp.ok).toBe(false);

      const env = buildCardTestEnv({
        uid: SYNTHETIC_UID,
        issuerKey: SYNTHETIC_ISSUER_KEY,
        balance: 25000,
      });

      const url1 = await readNdefUrlOverBridge(bridge);
      const res1 = await handleRequest(new Request(url1), env);
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as { tag?: string; k1?: string };
      expect(body1.tag).toBe("withdrawRequest");
      expect(body1.k1).toBe(new URL(url1).searchParams.get("c"));

      expect((await bridge.rpc({ op: "reset" })).ok).toBe(true);

      const url2 = await readNdefUrlOverBridge(bridge);
      expect(url2).not.toBe(url1);
      const res2 = await handleRequest(new Request(url2), env);
      expect(res2.status).toBe(200);
      const body2 = (await res2.json()) as { tag?: string; k1?: string };
      expect(body2.tag).toBe("withdrawRequest");
      expect(body2.k1).toBe(new URL(url2).searchParams.get("c"));
    } finally {
      await bridge.close();
    }
  });

  it("persists state-file across restarts: personalise fresh card, restart, tap, and verify key enforcement", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ntag424-bridge-"));
    const stateFile = path.join(dir, "card.json");
    const derived = deriveKeysFromHex(SYNTHETIC_UID, SYNTHETIC_ISSUER_KEY, 1);

    try {
      const bridge1 = new BridgeClient([
        "--uid",
        SYNTHETIC_UID.toUpperCase(),
        "--fresh",
        "--state-file",
        stateFile,
      ]);
      try {
        const state1 = await bridge1.rpc({ op: "state" });
        expect(state1.ok).toBe(true);
      } finally {
        await bridge1.close();
      }

      const { Ntag424Card } = await import("../../tools/ntag424/index.js");
      const card = Ntag424Card.fromJSON(readFileSync(stateFile, "utf8"));
      expect(splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x0c))).sw).toBe(SW_ISO_OK);
      const { session } = authenticateEv2First(card, 0, ZEROS);
      const urlTemplate = buildBoltcardUrlTemplate(WORKER_ORIGIN);
      const offsets = computeBoltcardSdmOffsets(urlTemplate);
      writeData(card, 2, 0, offsets.ndefBytes, "plain", session);
      changeFileSettings(
        card,
        session,
        2,
        buildChangeFileSettingsPayload({
          commMode: "plain",
          accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
          sdm: {
            enabled: true,
            uidMirror: true,
            ctrMirror: true,
            ctrLimitEnabled: false,
            encFileData: false,
            asciiMode: true,
            accessRights: { metaRead: 1, fileRead: 2, ctrRet: ACCESS_NEVER },
            uidOffset: null,
            ctrOffset: null,
            piccDataOffset: offsets.piccDataOffset,
            macInputOffset: offsets.macOffset,
            encOffset: null,
            encLength: null,
            macOffset: offsets.macOffset,
            ctrLimit: null,
          },
        }),
      );
      const newKeys = [
        hexToBytes(derived.k0),
        hexToBytes(derived.k1),
        hexToBytes(derived.k2),
        hexToBytes(derived.k3),
        hexToBytes(derived.k4),
      ] as const;
      for (let i = 4; i >= 1; i -= 1) {
        changeKey(card, session, i, newKeys[i]!, 1, ZEROS);
      }
      changeKey(card, session, 0, newKeys[0], 1);
      writeFileSync(stateFile, JSON.stringify(card.toJSON(), null, 2) + "\n");

      const bridge2 = new BridgeClient(["--state-file", stateFile]);
      let tap1Url: string;
      try {
        const env = buildCardTestEnv({
          uid: SYNTHETIC_UID,
          issuerKey: SYNTHETIC_ISSUER_KEY,
          balance: 10000,
        });
        tap1Url = await readNdefUrlOverBridge(bridge2);
        const r1 = await handleRequest(new Request(tap1Url), env);
        expect(r1.status).toBe(200);
      } finally {
        await bridge2.close();
      }

      const bridge3 = new BridgeClient(["--state-file", stateFile]);
      try {
        const env = buildCardTestEnv({
          uid: SYNTHETIC_UID,
          issuerKey: SYNTHETIC_ISSUER_KEY,
          balance: 10000,
        });
        const tap2Url = await readNdefUrlOverBridge(bridge3);
        expect(tap2Url).not.toBe(tap1Url);
        const r2 = await handleRequest(new Request(tap2Url), env);
        expect(r2.status).toBe(200);
        const stateAfter = await bridge3.rpc({ op: "state" });
        const parsed = stateAfter.state as { files: Array<{ sdmReadCtr: number }> };
        expect(parsed.files[1]?.sdmReadCtr).toBe(2);
      } finally {
        await bridge3.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
