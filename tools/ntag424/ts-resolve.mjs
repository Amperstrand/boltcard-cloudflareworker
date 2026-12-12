#!/usr/bin/env node
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MODEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const FLAG = Symbol.for("ntag424.tsResolveHook");

export function registerTsResolveHook() {
  const globalFlags = globalThis;
  if (globalFlags[FLAG]) {
    return;
  }
  globalFlags[FLAG] = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentURL = context.parentURL;
      if (
        parentURL &&
        specifier.startsWith(".") &&
        specifier.endsWith(".js") &&
        fileURLToPath(parentURL).startsWith(MODEL_DIR + path.sep)
      ) {
        const tsPath = path.resolve(path.dirname(fileURLToPath(parentURL)), `${specifier.slice(0, -3)}.ts`);
        if (existsSync(tsPath)) {
          return { url: pathToFileURL(tsPath).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

registerTsResolveHook();
