import { TAILWIND_CSS, TAILWIND_CSS_HASH } from "./tailwind-css.js";
import { cacheControlFor } from "./cachePolicy.js";

/** The one stylesheet the Worker serves, under the policy of the address asked for (issue #197). */
export function serveTailwindCss(ifNoneMatch: string | null, version: string | null = null): Response {
  const etag = `"${TAILWIND_CSS_HASH}"`;
  const headers = {
    "Content-Type": "text/css; charset=utf-8",
    "Cache-Control": cacheControlFor(version, TAILWIND_CSS_HASH),
    ETag: etag,
  };

  if (ifNoneMatch === etag) return new Response(null, { status: 304, headers });

  return new Response(TAILWIND_CSS, { headers });
}
