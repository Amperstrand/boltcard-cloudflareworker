import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Router } from "itty-router";
import type { AppRouter } from "../../middleware/withOperatorAuth.js";
import { registerStaticRoutes } from "../../routes/static.js";
import { registerPublicRoutes } from "../../routes/public.js";
import { registerOperatorRoutes } from "../../routes/operator.js";
import { registerApiRoutes } from "../../routes/api.js";
import { registerAdminRoutes } from "../../routes/admin.js";

// ROUTE-INVENTORY.md is the list a security review reads: which routes exist
// and what stands in front of each. A route that is registered but not in the
// table, or a guard that was dropped without the table noticing, must fail a
// test. The route set comes from the router itself (every method, including
// OPTIONS and HEAD); the guard comes from the registration line.

const INVENTORY = new URL("../../docs/engineering-campaign/ROUTE-INVENTORY.md", import.meta.url);
const MODULES: [file: string, register: (router: AppRouter) => void][] = [
  ["routes/public.ts", registerPublicRoutes],
  ["routes/operator.ts", registerOperatorRoutes],
  ["routes/api.ts", registerApiRoutes],
  ["routes/admin.ts", registerAdminRoutes],
  ["routes/static.ts", registerStaticRoutes],
];
/** Middleware that can wrap a handler on its registration line. */
const WRAPPERS = ["withOperatorAuth", "withKeyEndpointAuth", "withHostPinning", "noStore"];
/** The operator routes that must stay reachable without a session. */
const SESSION_ROUTES = ["GET /operator/login", "POST /operator/login", "POST /operator/logout"];

type Route = { file: string; method: string; path: string };
const key = (route: Route): string => `${route.method} ${route.path}  (${route.file})`;
const sorted = (keys: string[]): string[] => [...keys].sort();

/** What each route file gives the router. itty-router holds a route as [method, params, handlers, path]. */
function registered(): Route[] {
  const routes: Route[] = [];
  for (const [file, register] of MODULES) {
    const router: AppRouter = Router();
    register(router);
    const entries = (router as unknown as { routes: [string, unknown, unknown, string][] }).routes;
    for (const [method, , , path] of entries) {
      routes.push({ file, method: method.toUpperCase(), path: path === "" ? "/" : path });
    }
  }
  return routes;
}

/** The rows of the inventory table. index.ts is checked on its own. */
function inventoried(): (Route & { guard: string })[] {
  const rows: (Route & { guard: string })[] = [];
  for (const line of readFileSync(INVENTORY, "utf8").split("\n")) {
    const m = /^\| `([^`]+)` \| (\w+) \| `([^`]*)` \| ([^|]+) \|/.exec(line);
    const cell = (index: number): string => m?.[index] ?? "";
    if (m && cell(1) !== "index.ts") {
      rows.push({ file: cell(1), method: cell(2).toUpperCase(), path: cell(3) || "/", guard: cell(4).trim() });
    }
  }
  return rows;
}

/** One registration statement: from its handler to the next registration. */
function statement(route: Route): string {
  const source = readFileSync(new URL(`../../${route.file}`, import.meta.url), "utf8");
  // The router holds the root as "", a route file may write it as "/" or as "".
  const literal = route.path === "/" ? '(?:""|"/")' : `"${route.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`;
  const start = new RegExp(`^\\s*router\\.${route.method.toLowerCase()}\\(\\s*${literal}\\s*,\\s*`, "m").exec(source);
  if (!start) throw new Error(`${route.file} has no registration of ${route.method} ${route.path}`);
  const rest = source.slice(start.index + start[0].length);
  const end = rest.search(/\n\s*router\.\w+\(/);
  return end === -1 ? rest : rest.slice(0, end);
}

/** The middleware named first on the registration line, or "none" when the handler is bare. */
function guardOf(route: Route): string {
  const first = /^([\w.]+)/.exec(statement(route))?.[1];
  return first && WRAPPERS.includes(first) ? first : "none";
}

describe("ROUTE-INVENTORY.md against the code", () => {
  const code = registered();
  const table = inventoried();

  it("lists every registered route exactly once, and nothing else", () => {
    expect(table.length).toBeGreaterThan(0);
    const inCode = sorted(code.map(key));
    const inTable = sorted(table.map(key));
    expect(new Set(inCode).size, "duplicate route registration in code").toBe(inCode.length);
    expect(new Set(inTable).size, "duplicate row in ROUTE-INVENTORY.md").toBe(inTable.length);
    expect(inTable).toEqual(inCode);
  });

  it("names the guard that is really wrapped around each handler", () => {
    const wrong = table.filter((row) => {
      const claimed = row.guard === "none" || row.guard === "redirect only" ? "none" : row.guard;
      return claimed !== guardOf(row);
    });
    expect(wrong.map((row) => `${key(row)}: the table says ${row.guard}, the code has ${guardOf(row)}`)).toEqual([]);
  });

  it("lists the catch-all that index.ts registers, and nothing else for index.ts", () => {
    const index = readFileSync(new URL("../../index.ts", import.meta.url), "utf8");
    const regCalls = [...index.matchAll(/^\s*(register\w+Routes)\(router\);/gm)].map((m) => m[1]);
    expect(sorted(regCalls as string[])).toEqual(sorted(MODULES.map(([, fn]) => fn.name)));
    const directRoutes = [...index.matchAll(/^\s*router\.(\w+)\(\s*"([^"]*)"/gm)].map((m) => `${(m[1] ?? "").toUpperCase()} ${m[2] ?? ""}`);
    expect(directRoutes).toEqual(["ALL *"]);
    const rows = readFileSync(INVENTORY, "utf8").split("\n").filter((line) => line.startsWith("| `index.ts`"));
    expect(rows.map((line) => line.split("|").slice(1, 5).map((cell) => cell.trim()))).toEqual([["`index.ts`", "ALL", "`*`", "none"]]);
  });

  it("keeps every operator route behind the operator session, except the ones that establish or end it", () => {
    const bare = code.filter(
      (route) => route.path.startsWith("/operator") && !SESSION_ROUTES.includes(`${route.method} ${route.path}`) && guardOf(route) !== "withOperatorAuth",
    );
    expect(bare.map(key)).toEqual([]);
  });
});
