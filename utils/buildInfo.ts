import { getStaticJsHashes } from "../static/js/registry.js";

declare const __BUILD_REVISION__: string | undefined;

export function resolveBuildRevision(injected: unknown): string {
  if (typeof injected === "string") {
    const trimmed = injected.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "dev";
}

export const BUILD_REVISION: string = resolveBuildRevision(
  typeof __BUILD_REVISION__ !== "undefined" ? __BUILD_REVISION__ : undefined
);

export const JS_FINGERPRINT: string = Object.values(getStaticJsHashes()).sort().join(",");

