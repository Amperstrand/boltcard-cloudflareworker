/** A fixed asset is sent immutable for a year under one address only: the one that carries the hash of what is served. */
export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** Under every other address the same bytes are asked for again on every load. */
export const REVALIDATE_CACHE_CONTROL = "public, max-age=0";

export function cacheControlFor(version: string | null | undefined, hash: string): string {
  return version === hash ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL;
}
