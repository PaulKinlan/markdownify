export interface CacheKeyParams {
  normalizedUrl: string;
  selector?: string;
  links: "strip" | "keep";
  render: "fetch" | "js";
  format: "markdown" | "json";
}

export const CACHE_TTL_SECONDS = 600; // 10 minutes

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
