import { test, expect, type Page } from "@playwright/test";

const HASH = /^[0-9a-f]{12}$/;
const REQUEST_ID = /^[0-9a-f-]{8}$/;
const NO_CACHE = /(?:^|,)\s*no-cache(?:,|$)/;
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "public, max-age=0";
const OTHER_VERSION = "000000000000";
const NFC_RAN = () => typeof (window as unknown as { BoltcardNfc?: { acquire?: unknown } }).BoltcardNfc?.acquire === "function";

interface Served {
  address: string;
  requestId: string | undefined;
  policy: string | undefined;
  status: number;
}

interface Seen {
  documents: Served[];
  scripts: Served[];
  stylesheets: Served[];
  errors: string[];
}

function watch(page: Page): Seen {
  const seen: Seen = { documents: [], scripts: [], stylesheets: [], errors: [] };
  page.on("response", (response) => {
    const url = new URL(response.url());
    const headers = response.headers();
    const served: Served = {
      address: url.pathname + url.search,
      requestId: headers["x-request-id"],
      policy: headers["cache-control"],
      status: response.status(),
    };
    if (response.request().resourceType() === "document") seen.documents.push(served);
    if (url.pathname.startsWith("/static/js/")) seen.scripts.push(served);
    if (url.pathname.startsWith("/static/css/")) seen.stylesheets.push(served);
  });
  page.on("pageerror", (error) => seen.errors.push(error.message));
  return seen;
}

function fromTheWorker(entries: Served[], known: Set<string | undefined>): Served[] {
  return entries.filter((entry) => entry.requestId !== undefined && !known.has(entry.requestId));
}

async function loadScript(page: Page, address: string): Promise<void> {
  await page.goto("/sw-clear");
  await page.setContent(`<script src="${address}"></script>`);
}

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

test("a page is fetched from the Worker on every load and is marked no-cache", async ({ page }) => {
  const seen = watch(page);
  for (const path of ["/login", "/card"]) {
    await page.goto(path);
    await page.reload();
  }
  expect(seen.documents.map((entry) => entry.address)).toEqual(["/login", "/login", "/card", "/card"]);
  for (const entry of seen.documents) expect(entry.policy, entry.address).toMatch(NO_CACHE);
  expect(new Set(seen.documents.map((entry) => entry.requestId)).size, "four loads, four Worker requests").toBe(4);
  for (const entry of seen.documents) expect(entry.requestId, entry.address).toMatch(REQUEST_ID);
});

test("every script a page loads carries the hash of the bytes the Worker serves under it", async ({ page, request }) => {
  const seen = watch(page);
  const response = await page.goto("/login");
  await page.waitForLoadState("networkidle");
  const named = [...(await response!.text()).matchAll(/<script src="\/static\/js\/([a-z0-9-]+\.js)\?v=([0-9a-f]{12})"/g)];
  expect(named.length).toBeGreaterThan(5);

  for (const match of named) {
    const address = `/static/js/${match[1]}?v=${match[2]}`;
    const loaded = seen.scripts.find((entry) => entry.address === address);
    expect(loaded, `${match[1]} is loaded by the browser`).toBeDefined();
    expect(loaded!.policy, address).toBe(IMMUTABLE);
    const served = await request.get(address);
    expect(served.headers()["etag"], address).toBe(`"${match[2]}"`);
  }
  for (const entry of seen.scripts) expect(entry.address, "no script under a bare address").toMatch(/\?v=[0-9a-f]{12}$/);
  expect(seen.errors).toEqual([]);
});

test("a script is taken from the Worker under an address the browser has not seen, and must-revalidate under a version that is not the content hash", async ({
  page,
  request,
}) => {
  const pageHtml = await (await request.get("/login")).text();
  const named = /\/static\/js\/nfc\.js\?v=([0-9a-f]{12})/.exec(pageHtml)![1]!;
  expect(named).toMatch(HASH);
  const seen = watch(page);

  await loadScript(page, `/static/js/nfc.js?v=${named}`);
  expect(seen.scripts).toHaveLength(1);
  expect(seen.scripts[0]).toMatchObject({ policy: IMMUTABLE, status: 200 });
  expect(await page.evaluate(NFC_RAN)).toBe(true);

  await loadScript(page, `/static/js/nfc.js?v=${OTHER_VERSION}`);
  expect(seen.scripts).toHaveLength(2);
  expect(seen.scripts[1]!.address).toBe(`/static/js/nfc.js?v=${OTHER_VERSION}`);
  expect(seen.scripts[1]!.policy).toBe(REVALIDATE);
  expect(seen.scripts[1]!.status).toBe(200);
  expect(fromTheWorker(seen.scripts, new Set([seen.scripts[0]!.requestId]))).toHaveLength(1);
  expect(await page.evaluate(NFC_RAN)).toBe(true);
  expect(seen.errors).toEqual([]);
});

test("a page that names a script without a version does not keep that script across a deploy", async ({ page, context }) => {
  const bare = "/static/js/nfc.js";
  const firstPage = watch(page);
  await loadScript(page, bare);
  expect(firstPage.scripts).toHaveLength(1);
  expect(firstPage.scripts[0]!.policy, bare).toBe(REVALIDATE);
  expect(await page.evaluate(NFC_RAN)).toBe(true);

  const second = await context.newPage();
  const secondPage = watch(second);
  await loadScript(second, bare);
  const asked = fromTheWorker(secondPage.scripts, new Set([firstPage.scripts[0]!.requestId]));
  expect(asked, "the browser asks the Worker for the unversioned address again").toHaveLength(1);
  expect(await second.evaluate(NFC_RAN)).toBe(true);
  expect(secondPage.errors).toEqual([]);
});

test("a reload takes the page from the Worker and the unchanged scripts from the browser's cache", async ({ page }) => {
  const seen = watch(page);
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  const firstLoad = seen.scripts.length;
  expect(firstLoad).toBeGreaterThan(5);
  const known = new Set(seen.scripts.map((entry) => entry.requestId));

  await page.reload();
  await page.waitForLoadState("networkidle");
  expect(seen.documents.map((entry) => entry.address)).toEqual(["/login", "/login"]);
  expect(fromTheWorker(seen.documents, new Set([seen.documents[0]!.requestId]))).toHaveLength(1);
  expect(fromTheWorker(seen.scripts.slice(firstLoad), known), "no script is asked for again").toEqual([]);
  expect(await page.evaluate(NFC_RAN)).toBe(true);
  expect(seen.errors).toEqual([]);
});

test("the stylesheet a page loads carries the hash of the bytes the Worker serves under it, and no other address is immutable (issue #197)", async ({ page, request }) => {
  const seen = watch(page);
  const response = await page.goto("/login");
  await page.waitForLoadState("networkidle");
  const named = [...(await response!.text()).matchAll(/<link rel="stylesheet" href="\/static\/css\/tailwind\.css\?v=([0-9a-f]{12})"/g)];
  expect(named.length).toBe(1);
  const hash = named[0]![1]!;
  const address = `/static/css/tailwind.css?v=${hash}`;

  const loaded = seen.stylesheets.find((entry) => entry.address === address);
  expect(loaded, "the stylesheet is loaded by the browser under the address the page names").toBeDefined();
  expect(loaded!.policy, address).toBe(IMMUTABLE);
  const served = await request.get(address);
  expect(served.headers()["etag"], address).toBe(`"${hash}"`);
  expect(served.headers()["content-type"], address).toContain("text/css");

  for (const other of ["/static/css/tailwind.css", `/static/css/tailwind.css?v=${OTHER_VERSION}`]) {
    expect((await request.get(other)).headers()["cache-control"], other).toBe(REVALIDATE);
  }
});
