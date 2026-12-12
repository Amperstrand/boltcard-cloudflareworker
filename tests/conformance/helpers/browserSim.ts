/**
 * Loads the SHIPPED browser-side card simulator (`static/js/virtual-card-sim.js`,
 * the aes-js SUN generator behind every virtual-card tap) into a sandbox and
 * drives it through its public E2E hook `window._vcTap()`.
 *
 * The source is the real file, read with Vite's `?raw` import and executed
 * unmodified. The browser globals the IIFE touches are passed in as plain
 * parameters, so no node:vm and no DOM are needed.
 */
import aesjs from "aes-js";
import simSource from "../../../static/js/virtual-card-sim.js?raw";

export interface BrowserSimCard {
  uid: string;
  k1: string;
  k2: string;
  counter: number;
}

export interface BrowserSimTap {
  p: string;
  c: string;
  counter: number;
}

type Hook = () => BrowserSimTap | null;

export function browserSimTap(card: BrowserSimCard): BrowserSimTap {
  const store = new Map<string, string>([["virtual_boltcard", JSON.stringify(card)]]);
  const window: Record<string, unknown> = {};
  const element = (): Record<string, unknown> => ({
    style: {},
    classList: { add: () => undefined },
    children: [],
    setAttribute: () => undefined,
    appendChild: () => undefined,
    addEventListener: () => undefined,
    querySelector: () => null,
  });
  const document = {
    readyState: "loading",
    addEventListener: () => undefined,
    createElement: element,
    body: { appendChild: () => undefined },
    head: { appendChild: () => undefined },
    getElementById: () => null,
  };
  const localStorage = {
    getItem: (key: string): string | null => store.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      store.set(key, value);
    },
    removeItem: (key: string): void => {
      store.delete(key);
    },
  };
  const location = { origin: "https://example.com", href: "", pathname: "/", reload: () => undefined };
  const navigator = { permissions: { query: () => Promise.resolve({ state: "denied" }) } };
  const run = new Function(
    "window", "localStorage", "document", "location", "aesjs", "navigator",
    `${simSource}\n;return window;`,
  ) as (...args: unknown[]) => Record<string, unknown>;
  const exposed = run(window, localStorage, document, location, aesjs, navigator);
  const tap = (exposed._vcTap as Hook | undefined)?.call(exposed);
  if (!tap) throw new Error("virtual-card-sim.js: _vcTap() returned null (no virtual card loaded)");
  return { p: tap.p, c: tap.c, counter: tap.counter };
}
