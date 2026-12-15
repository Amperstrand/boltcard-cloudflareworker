import { describe, it, expect } from "vitest";
import { runInNewContext } from "node:vm";
import { SW_JS } from "../static/pwa-assets.js";
import { getStaticJsHash } from "../static/js/registry.js";
import { handleRequest } from "../index.js";
import { makePageEnv } from "./testHelpers.js";

const ORIGIN = "https://example.com";
const CACHE_NAME = /var CACHE_NAME = '([^']+)'/.exec(SW_JS)![1]!;

type SwRequest = { url: string; mode: string };
type Network = (url: string) => Promise<Response>;

interface ServiceWorkerHarness {
  install(): Promise<void>;
  fetch(request: SwRequest): Promise<Response | undefined>;
  networkCalls(): string[];
  stored(): string[];
  cacheNames(): string[];
}

function runServiceWorker(answer: Network): ServiceWorkerHarness {
  const listeners: Record<string, Array<(event: unknown) => void>> = {};
  const stores = new Map<string, Map<string, Response>>();
  const calls: string[] = [];

  const store = (name: string): Map<string, Response> => {
    let entries = stores.get(name);
    if (!entries) {
      entries = new Map();
      stores.set(name, entries);
    }
    return entries;
  };
  const keyOf = (request: string | SwRequest): string => new URL(typeof request === "string" ? request : request.url, ORIGIN).href;
  const networkFetch = (request: string | SwRequest): Promise<Response> => {
    const url = keyOf(request);
    calls.push(url);
    return answer(url);
  };

  const caches = {
    open: async (name: string) => ({
      match: async (request: string | SwRequest) => store(name).get(keyOf(request))?.clone(),
      put: async (request: string | SwRequest, response: Response) => {
        store(name).set(keyOf(request), response.clone());
      },
      addAll: async (urls: string[]) => {
        for (const url of urls) store(name).set(keyOf(url), (await networkFetch(url)).clone());
      },
      delete: async (request: string | SwRequest) => store(name).delete(keyOf(request)),
    }),
    match: async (request: string | SwRequest) => {
      for (const entries of stores.values()) {
        const hit = entries.get(keyOf(request));
        if (hit) return hit.clone();
      }
      return undefined;
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };

  runInNewContext(
    SW_JS,
    {
      self: {
        addEventListener: (type: string, handler: (event: unknown) => void) => {
          (listeners[type] ??= []).push(handler);
        },
        skipWaiting: () => Promise.resolve(),
        clients: { claim: () => Promise.resolve() },
      },
      caches,
      fetch: networkFetch,
      URL,
      Response,
      Date,
      Promise,
      JSON,
    },
  );

  async function fire(type: string, request: SwRequest): Promise<Response | undefined> {
    let answer: Promise<Response> | undefined;
    let pending: Promise<unknown> | undefined;
    const event = {
      request,
      respondWith: (promise: Promise<Response>) => {
        answer = promise;
      },
      waitUntil: (promise: Promise<unknown>) => {
        pending = promise;
      },
    };
    for (const handler of listeners[type] ?? []) handler(event);
    await (pending ?? Promise.resolve());
    const response = await answer;
    await new Promise((resolve) => setTimeout(resolve, 0));
    return response;
  }

  return {
    install: async () => {
      await fire("install", { url: `${ORIGIN}/`, mode: "no-cors" });
    },
    fetch: (request) => fire("fetch", request),
    networkCalls: () => [...calls],
    stored: () => [...(stores.get(CACHE_NAME)?.keys() ?? [])].map((url) => url.slice(ORIGIN.length)),
    cacheNames: () => [...stores.keys()],
  };
}

const script = (path: string): SwRequest => ({ url: ORIGIN + path, mode: "no-cors" });
const navigation = (path: string): SwRequest => ({ url: ORIGIN + path, mode: "navigate" });
const textNetwork = (): Network => (url) =>
  Promise.resolve(new Response(`network: ${url.slice(ORIGIN.length)}`, { headers: { "Content-Type": "text/plain" } }));
const workerNetwork = (): Network => (url) => handleRequest(new Request(url), makePageEnv());

describe("the service worker keeps a page script only under the address it was asked for (issue #170)", () => {
  const nfcHash = getStaticJsHash("nfc.js")!;
  const oldAddress = `/static/js/nfc.js?v=${"0".repeat(12)}`;
  const newAddress = `/static/js/nfc.js?v=${nfcHash}`;
  const bareAddress = "/static/js/nfc.js";

  it("precaches no script: its install list is the card page, the icon and the manifest", async () => {
    const sw = runServiceWorker(textNetwork());
    await sw.install();
    expect(sw.cacheNames()).toEqual([CACHE_NAME]);
    expect(sw.stored().sort()).toEqual(["/card", "/static/icons/bolt.svg", "/static/manifest.webmanifest"]);
  });

  it("answers a script from its cache under the same address, and goes to the network under a changed one", async () => {
    const sw = runServiceWorker(textNetwork());

    const first = await sw.fetch(script(oldAddress));
    expect(await first!.text()).toBe("network: " + oldAddress);
    expect(sw.stored()).toEqual([oldAddress]);

    const again = await sw.fetch(script(oldAddress));
    expect(await again!.text()).toBe("network: " + oldAddress);
    expect(sw.networkCalls(), "a second load of the same address does not reach the network").toEqual([ORIGIN + oldAddress]);

    const changed = await sw.fetch(script(newAddress));
    expect(await changed!.text()).toBe("network: " + newAddress);
    expect(sw.networkCalls()).toEqual([ORIGIN + oldAddress, ORIGIN + newAddress]);
    expect(sw.stored().sort()).toEqual([newAddress, oldAddress].sort());

    const bare = await sw.fetch(script(bareAddress));
    expect(await bare!.text()).toBe("network: " + bareAddress);
    const other = await sw.fetch(script(`/static/js/helpers.js?v=${nfcHash}`));
    expect(await other!.text()).toBe("network: /static/js/helpers.js?v=" + nfcHash);
    expect(sw.networkCalls()).toHaveLength(4);
  });

  it("stores what the Worker serves, and the Worker serves a year only under the address that carries the hash", async () => {
    const sw = runServiceWorker(workerNetwork());

    const versioned = await sw.fetch(script(newAddress));
    expect(versioned!.status).toBe(200);
    expect(versioned!.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    const stale = await sw.fetch(script(oldAddress));
    expect(stale!.headers.get("Cache-Control")).toBe("public, max-age=0");
    const bare = await sw.fetch(script(bareAddress));
    expect(bare!.headers.get("Cache-Control")).toBe("public, max-age=0");
    expect(sw.stored().sort()).toEqual([bareAddress, newAddress, oldAddress].sort());

    const cached = await sw.fetch(script(newAddress));
    expect(cached!.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(sw.networkCalls()).toHaveLength(3);
  });

  it("answers a navigation from the network while the network answers, for the precached card page too", async () => {
    let up = true;
    const sw = runServiceWorker((url) => (up ? textNetwork()(url) : Promise.reject(new TypeError("offline"))));
    await sw.install();
    const before = sw.networkCalls().length;

    for (const path of ["/login", "/card"]) {
      const response = await sw.fetch(navigation(path));
      expect(await response!.text(), path).toBe("network: " + path);
    }
    expect(sw.networkCalls().slice(before), "each navigation reaches the network").toEqual([`${ORIGIN}/login`, `${ORIGIN}/card`]);
  });

  it("answers a navigation from the precached card page only when the network fails", async () => {
    let up = true;
    const sw = runServiceWorker((url) => (up ? textNetwork()(url) : Promise.reject(new TypeError("offline"))));
    await sw.install();
    const before = sw.networkCalls().length;

    up = false;
    const offline = await sw.fetch(navigation("/login"));
    expect(await offline!.text()).toBe("network: /card");
    expect(sw.networkCalls().slice(before)).toEqual([`${ORIGIN}/login`]);
  });
});
