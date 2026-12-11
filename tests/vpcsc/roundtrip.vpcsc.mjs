import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const VENV_PY = process.env.VPCSC_VENV
  ? path.join(process.env.VPCSC_VENV, "bin", "python3")
  : path.join(REPO_ROOT, ".wrangler", "vpcsc-venv", "bin", "python3");
const PCSCD_BIN = "/usr/sbin/pcscd";
const VPCD_DRIVER = process.env.VPCSC_DRIVER || "/usr/lib/pcsc/drivers/serial/libifdvpcd.so";
const ROUNDTRIP_PY = path.join(REPO_ROOT, "tools", "vpcsc", "roundtrip.py");

function detectMissingCapabilities() {
  const missing = [];
  if (!existsSync(VENV_PY)) {
    missing.push(`python venv (${VENV_PY}; run tools/vpcsc/setup-venv.sh)`);
  }
  if (!existsSync(PCSCD_BIN)) {
    missing.push(`pcscd binary (${PCSCD_BIN})`);
  }
  if (!existsSync(VPCD_DRIVER)) {
    missing.push(`vpcd driver (${VPCD_DRIVER})`);
  }
  return missing;
}

const missingCapabilities = detectMissingCapabilities();

if (missingCapabilities.length > 0) {
  console.warn(
    `[vpcsc] SKIPPED — missing virtual PC/SC capabilities: ${missingCapabilities.join("; ")}`,
  );
}

describe("virtual PC/SC vertical round-trip", () => {
  const runOrSkip = missingCapabilities.length > 0 ? it.skip : it;

  runOrSkip(
    missingCapabilities.length > 0
      ? `SKIPPED: missing ${missingCapabilities.join(", ")}`
      : "runs roundtrip.py (card -> pcscd -> bridge -> worker + 9 error models)",
    () => {
      const workerPort = process.env.VPCSC_WORKER_PORT || "8896";
      const vpcdPort = process.env.VPCSC_PORT || "35990";
      const transcriptPath =
        process.env.VPCSC_TRANSCRIPT ||
        path.join(REPO_ROOT, ".wrangler", "vpcsc", "vitest-transcript.json");

      const out = execFileSync(
        VENV_PY,
        [
          ROUNDTRIP_PY,
          "--worker-port",
          workerPort,
          "--vpcd-port",
          vpcdPort,
          "--transcript",
          transcriptPath,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf-8",
          timeout: 170000,
        },
      );

      expect(out).toContain("[PASS] worker-up");
      expect(out).toContain("[PASS] worker-lnurlw-step1");
      expect(out).toContain("[PASS] worker-rejects-tamper");
      expect(out).toContain("ROUND-TRIP RESULT: PASS");
    },
  );
});
