export interface CacheKeyParams {
  normalizedUrl: string;
  selector?: string;
  links: "strip" | "keep";
  render: "fetch" | "js";
  format: "markdown" | "json";
}

export const CACHE_TTL_SECONDS = 600; // 10 minutes
export const CACHE_SWR_SECONDS = 3600; // 1 hour stale-while-revalidate window
export const CACHE_CONTROL_HEADER = `public, max-age=${CACHE_TTL_SECONDS}, stale-while-revalidate=${CACHE_SWR_SECONDS}`;
export const CACHED_AT_HEADER = "X-Markdownify-Cached-At";

export type CacheFreshness = "fresh" | "stale" | "expired";

export function buildCacheRequest(params: CacheKeyParams): Request {
  const cacheUrl = new URL("https://markdownify.cache.internal/v1");
  cacheUrl.searchParams.set("url", params.normalizedUrl);
  if (params.selector) cacheUrl.searchParams.set("selector", params.selector);
  cacheUrl.searchParams.set("links", params.links);
  cacheUrl.searchParams.set("render", params.render);
  cacheUrl.searchParams.set("format", params.format);
  return new Request(cacheUrl.toString(), { method: "GET" });
}

export function getDefaultCache(overrideCache?: Cache): Cache | null {
  if (overrideCache) return overrideCache;
  if (typeof caches !== "undefined" && "default" in caches) {
    return (caches as CacheStorage & { default: Cache }).default;
  }
  return null;
}

export async function getCachedResponse(
  cache: Cache | null,
  cacheKey: Request,
): Promise<Response | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(cacheKey);
    return hit ?? null;
  } catch {
    return null;
  }
}

export async function putCachedResponse(
  cache: Cache | null,
  cacheKey: Request,
  response: Response,
): Promise<void> {
  if (!cache) return;
  try {
    await cache.put(cacheKey, response);
  } catch {
    // Non-fatal cache write error
  }
}

/**
 * Evaluates whether a cached response is within `max-age` ("fresh"),
 * within the `stale-while-revalidate` window ("stale"), or past both ("expired").
 */
export function getCacheFreshness(response: Response, nowMs: number = Date.now()): CacheFreshness {
  const cachedAtRaw = response.headers.get(CACHED_AT_HEADER);
  let cachedAtMs: number | null = null;

  if (cachedAtRaw !== null) {
    const parsed = Number(cachedAtRaw);
    if (Number.isFinite(parsed)) {
      cachedAtMs = parsed;
    }
  } else {
    const dateRaw = response.headers.get("Date");
    if (dateRaw) {
      const parsedDate = Date.parse(dateRaw);
      if (Number.isFinite(parsedDate)) {
        cachedAtMs = parsedDate;
      }
    }
  }

  if (cachedAtMs === null) {
    return "fresh";
  }

  const ageSeconds = Math.max(0, (nowMs - cachedAtMs) / 1000);
  if (ageSeconds <= CACHE_TTL_SECONDS) {
    return "fresh";
  }
  if (ageSeconds <= CACHE_TTL_SECONDS + CACHE_SWR_SECONDS) {
    return "stale";
  }
  return "expired";
}

/**
 * Computes a deterministic strong ETag using Web Crypto SHA-256 hex digest.
 */
export async function computeEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `"${hex}"`;
}

function normalizeEtagForComparison(tag: string): string {
  return tag.trim().replace(/^W\//i, "");
}

/**
 * Checks whether an HTTP `If-None-Match` header matches the current ETag
 * according to RFC 9110 weak comparison semantics for GET/HEAD requests.
 */
export function matchesIfNoneMatch(
  ifNoneMatchHeader: string | null,
  currentEtag: string,
): boolean {
  if (!ifNoneMatchHeader) return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const target = normalizeEtagForComparison(currentEtag);
  const candidates = trimmed.match(/(?:W\/)?"(?:\\.|[^"])*"/gi);
  if (!candidates) return false;

  return candidates.some((candidate) => normalizeEtagForComparison(candidate) === target);
}
