import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("CONTRIBUTING.md setup instructions", () => {
  it("uses the actual repository name boltcard-cloudflareworker in clone and cd commands", () => {
    const content = readFileSync(path.join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");
    expect(content).toContain("git clone https://github.com/your-username/boltcard-cloudflareworker.git");
    expect(content).toContain("cd boltcard-cloudflareworker");
    expect(content).not.toContain("boltcard-cloudflare-worker");
  });
});
