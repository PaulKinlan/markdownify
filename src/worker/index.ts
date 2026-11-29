import { Hono } from "hono";
import {
  convertHtmlToMarkdown,
  convertPlainTextToResult,
  InvalidSelectorError,
  type ConvertResult,
  type LinksMode,
} from "./converter";
import { renderPageWithBrowser } from "./browser";
import {
  buildCacheRequest,
  CACHE_CONTROL_HEADER,
  CACHED_AT_HEADER,
  computeEtag,
  getCachedResponse,
  getCacheFreshness,
  getDefaultCache,
  matchesIfNoneMatch,
  putCachedResponse,
} from "./cache";
import { safeFetchWithRedirects, validateTargetUrl } from "./ssrf";

export interface AppDeps {
  fetchFn?: typeof fetch;
  cache?: Cache;
  browserRenderFn?: typeof renderPageWithBrowser;
  nowFn?: () => number;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, If-None-Match",
  "Access-Control-Expose-Headers":
    "ETag, X-Cache, X-Render-Mode, X-Word-Count, X-HTML-Bytes, X-Markdown-Bytes, X-Selector-Matched",
};

const LLMS_TXT = `# Markdownify

> Fast webpage-to-Markdown conversion API on Cloudflare Workers with SSRF protection, optional headless Chromium rendering, edge caching (SWR), ETag validation, and in-flight request coalescing.

## Endpoints

- \`GET /\` — Interactive web studio UI when \`?url=\` is omitted.
- \`GET /?url=<encoded-url>\` — Fetch and convert a public \`http:\` or \`https:\` webpage to Markdown or JSON.
- \`GET /health\` — JSON health check (\`{ ok, service, browserAvailable }\`).
- \`GET /llms.txt\` — This machine-readable API reference.
- \`OPTIONS *\` — CORS preflight (\`204 No Content\`).

## Query Parameters (\`GET /?url=...\`)

- \`url\` (required for conversion): Public \`http:\` or \`https:\` URL (max 2048 chars). Localhost, private/loopback/link-local/CGNAT/metadata IPs, and single-label hostnames are blocked.
- \`selector\` (optional): CSS selector to scope extraction (e.g. \`article\`, \`main\`, \`.post-content\`).
- \`links\` (optional, default \`strip\`): \`strip\` unwraps \`<a>\` tags to plain text; \`keep\` emits resolved \`[text](url)\` Markdown links.
- \`render\` (optional, default \`fetch\`): \`fetch\` uses direct HTTP fetch; \`js\` renders the page via Cloudflare Browser Rendering (headless Chromium) and falls back to \`fetch\` if unavailable or timed out (\`X-Render-Mode: fetch-fallback\`).
- \`format\` (optional, default \`markdown\`): \`markdown\` (\`md\`) or \`json\`.
- \`nocache\` (optional, default \`0\`): Set \`1\` or \`true\` to bypass edge Cache reads and in-flight request coalescing.

## Content Negotiation (\`Accept\` Header)

When \`format\` is not explicitly specified:
- \`Accept: application/json\` (without \`text/html\` or \`*/*\`) returns \`application/json; charset=utf-8\` containing \`{ title, url, markdown, wordCount, excerpt, htmlBytes, markdownBytes, selectorMatched, cached, mode }\`.
- \`Accept: text/markdown\` (or default) returns \`text/markdown; charset=utf-8\` formatted as \`# <title>\\n\\n<markdown>\`.

## Caching, ETag & Coalescing Behavior

- **Cache-Control:** \`${CACHE_CONTROL_HEADER}\` (10-minute fresh TTL + 1-hour stale-while-revalidate window).
- **X-Cache:** \`MISS\` (fetched upstream), \`HIT\` (fresh edge cache hit), or \`STALE\` (served immediately from stale cache while revalidating in the background via \`ctx.waitUntil\`).
- **ETag / Conditional Requests:** Responses include a deterministic SHA-256 \`ETag\`. Send \`If-None-Match: "<etag>"\` to receive \`304 Not Modified\` with \`ETag\`, \`Cache-Control\`, \`X-Cache\`, and CORS headers.
- **In-Flight Coalescing:** Concurrent identical \`!nocache\` requests within the same Worker isolate share one upstream fetch and conversion, while returning independent responses per caller.
- **Response Headers:** \`ETag\`, \`X-Cache\`, \`X-Render-Mode\`, \`X-Word-Count\`, \`X-HTML-Bytes\`, \`X-Markdown-Bytes\`, \`X-Selector-Matched\`, \`Vary: Accept\`.

## Examples

\`\`\`bash
# Fetch clean Markdown
curl "https://markdownify.kinlan-test.workers.dev/?url=https%3A%2F%2Fexample.com"

# Scope to <main>, keep links, and request JSON via Accept header
curl -H "Accept: application/json" \\
  "https://markdownify.kinlan-test.workers.dev/?url=https%3A%2F%2Fexample.com&selector=main&links=keep"

# Conditional request with ETag
curl -i -H 'If-None-Match: "<etag>"' \\
  "https://markdownify.kinlan-test.workers.dev/?url=https%3A%2F%2Fexample.com"
\`\`\`
`;

const FALLBACK_LANDING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Markdownify Webpage</title>
</head>
<body>
  <main>
    <h1>Markdownify Webpage</h1>
    <p>Convert any public webpage to clean Markdown via <code>GET /?url=https://example.com</code>.</p>
    <form action="/" method="GET">
      <label for="url">Webpage URL</label>
      <input id="url" name="url" type="url" required placeholder="https://example.com">
      <button type="submit">Convert to Markdown</button>
    </form>
  </main>
</body>
</html>`;

function shouldReturnJson(request: Request, formatParam: string | null): boolean {
  if (formatParam === "json") return true;
  if (formatParam === "markdown" || formatParam === "md") return false;

  const accept = request.headers.get("Accept")?.toLowerCase() ?? "";
  return (
    accept.includes("application/json") &&
    !accept.includes("text/html") &&
    !accept.includes("*/*")
  );
}

function buildErrorResponse(
  status: number,
  message: string,
  wantsJson: boolean,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    ...CORS_HEADERS,
    ...extraHeaders,
  });

  if (wantsJson) {
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify({ error: message, status }), { status, headers });
  }

  headers.set("Content-Type", "text/markdown; charset=utf-8");
  return new Response(`# Error (${status})\n\n${message}\n`, { status, headers });
}

function safeWaitUntil(ctx: ExecutionContext | undefined, promise: Promise<unknown>): void {
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(promise);
  }
}

function getExecutionContext(c: { executionCtx: ExecutionContext }): ExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

function build304Response(sourceHeaders: Headers): Response {
  const headers = new Headers(sourceHeaders);
  headers.delete("Content-Length");
  headers.delete(CACHED_AT_HEADER);
  return new Response(null, { status: 304, headers });
}

interface ConversionSuccess {
  ok: true;
  status: 200;
  body: string;
  contentType: string;
  etag: string;
  mode: "fetch" | "browser" | "fetch-fallback";
  finalUrl: string;
  result: ConvertResult;
  fallbackReason?: string;
}

interface ConversionFailure {
  ok: false;
  status: number;
  error: string;
}

type ConversionOutcome = ConversionSuccess | ConversionFailure;

function buildConversionHeaders(
  outcome: ConversionSuccess,
  xCache: "MISS" | "HIT" | "STALE",
): Headers {
  const headers = new Headers({
    ...CORS_HEADERS,
    "Content-Type": outcome.contentType,
    "Cache-Control": CACHE_CONTROL_HEADER,
    ETag: outcome.etag,
    Vary: "Accept",
    "X-Cache": xCache,
    "X-Render-Mode": outcome.mode,
    "X-Word-Count": String(outcome.result.wordCount),
    "X-HTML-Bytes": String(outcome.result.htmlBytes),
    "X-Markdown-Bytes": String(outcome.result.markdownBytes),
    "X-Selector-Matched": String(outcome.result.selectorMatched),
  });

  if (outcome.fallbackReason) {
    headers.set("X-Browser-Fallback-Reason", outcome.fallbackReason.slice(0, 120));
  }

  return headers;
}

function buildCacheableResponse(outcome: ConversionSuccess, nowMs: number): Response {
  const headers = buildConversionHeaders(outcome, "MISS");
  headers.set("Date", new Date(nowMs).toUTCString());
  headers.set(CACHED_AT_HEADER, String(nowMs));
  return new Response(outcome.body, { status: 200, headers });
}

export function createApp(deps: AppDeps = {}) {
  const app = new Hono<{ Bindings: Env }>();
  const inFlight = new Map<string, Promise<ConversionOutcome>>();
  const nowFn = deps.nowFn ?? Date.now;

  app.options("*", () => {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  });

  app.get("/health", (c) => {
    const env = c.env as Partial<Env> | undefined;
    return c.json(
      {
        ok: true,
        service: "markdownify",
        browserAvailable: Boolean(env?.BROWSER),
      },
      200,
      CORS_HEADERS,
    );
  });

  app.get("/llms.txt", () => {
    return new Response(LLMS_TXT, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      },
    });
  });

  async function executeConversion(params: {
    normalizedUrl: string;
    selector?: string;
    links: LinksMode;
    render: "fetch" | "js";
    wantsJson: boolean;
    env: Partial<Env> | undefined;
  }): Promise<ConversionOutcome> {
    const { normalizedUrl, selector, links, render, wantsJson, env } = params;
    const browserRenderFn = deps.browserRenderFn ?? renderPageWithBrowser;

    let mode: "fetch" | "browser" | "fetch-fallback" = "fetch";
    let html = "";
    let finalUrl = normalizedUrl;
    let contentType = "text/html";
    let fallbackReason: string | undefined;

    if (render === "js") {
      const browserResult = await browserRenderFn(env?.BROWSER, normalizedUrl);
      if (browserResult.ok) {
        mode = "browser";
        html = browserResult.html;
        finalUrl = browserResult.finalUrl;
      } else {
        mode = "fetch-fallback";
        fallbackReason = browserResult.reason;
        console.log(
          JSON.stringify({
            level: "warn",
            message: "browser rendering unavailable, falling back to fetch",
            url: normalizedUrl,
            reason: browserResult.reason,
          }),
        );
      }
    }

    if (mode !== "browser") {
      const fetchResult = await safeFetchWithRedirects(normalizedUrl, {
        fetchFn: deps.fetchFn,
      });

      if (!fetchResult.ok) {
        console.error(
          JSON.stringify({
            message: "upstream fetch failed",
            url: normalizedUrl,
            status: fetchResult.status,
            error: fetchResult.error,
          }),
        );
        return { ok: false, status: fetchResult.status, error: fetchResult.error };
      }

      html = fetchResult.bodyText;
      finalUrl = fetchResult.finalUrl;
      contentType = fetchResult.contentType;
    }

    let result: ConvertResult;
    try {
      const mime = contentType.split(";")[0].trim().toLowerCase();
      if (
        !selector &&
        (mime === "text/markdown" || mime === "text/x-markdown" || mime === "text/plain")
      ) {
        result = convertPlainTextToResult(html, { url: finalUrl, contentType });
      } else {
        result = await convertHtmlToMarkdown(html, {
          url: finalUrl,
          selector,
          links,
        });
      }
    } catch (error) {
      if (error instanceof InvalidSelectorError) {
        return { ok: false, status: 400, error: error.message };
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "conversion failed",
          url: finalUrl,
          error: message,
        }),
      );
      return { ok: false, status: 500, error: "Failed to convert webpage to Markdown." };
    }

    const outContentType = wantsJson
      ? "application/json; charset=utf-8"
      : "text/markdown; charset=utf-8";

    const body = wantsJson
      ? JSON.stringify({
          title: result.title,
          url: finalUrl,
          markdown: result.markdown,
          wordCount: result.wordCount,
          excerpt: result.excerpt,
          htmlBytes: result.htmlBytes,
          markdownBytes: result.markdownBytes,
          selectorMatched: result.selectorMatched,
          cached: false,
          mode,
        })
      : result.markdown;

    const etag = await computeEtag(body);

    console.log(
      JSON.stringify({
        message: "markdownify conversion succeeded",
        url: finalUrl,
        mode,
        format: wantsJson ? "json" : "markdown",
        links,
        hasSelector: Boolean(selector),
        wordCount: result.wordCount,
        htmlBytes: result.htmlBytes,
        markdownBytes: result.markdownBytes,
      }),
    );

    return {
      ok: true,
      status: 200,
      body,
      contentType: outContentType,
      etag,
      mode,
      finalUrl,
      result,
      fallbackReason,
    };
  }

  async function getOrCoalesceConversion(
    coalesceKey: string,
    taskFn: () => Promise<ConversionOutcome>,
    useCoalescing: boolean,
  ): Promise<{ outcome: ConversionOutcome; isLeader: boolean }> {
    if (!useCoalescing) {
      return { outcome: await taskFn(), isLeader: true };
    }

    const existing = inFlight.get(coalesceKey);
    if (existing) {
      return { outcome: await existing, isLeader: false };
    }

    const promise = taskFn().finally(() => {
      inFlight.delete(coalesceKey);
    });
    inFlight.set(coalesceKey, promise);
    return { outcome: await promise, isLeader: true };
  }

  app.get("/", async (c) => {
    const requestUrl = new URL(c.req.url);
    const hasUrlParam = requestUrl.searchParams.has("url");

    // Serve the interactive landing UI when visiting `/` without `?url=`
    if (!hasUrlParam) {
      const env = c.env as Partial<Env> | undefined;
      if (env?.ASSETS) {
        const assetRes = await env.ASSETS.fetch(c.req.raw);
        if (assetRes.ok) {
          return assetRes;
        }
      }
      return new Response(FALLBACK_LANDING_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    const rawUrl = requestUrl.searchParams.get("url") ?? "";
    const wantsJson = shouldReturnJson(c.req.raw, requestUrl.searchParams.get("format"));

    const validation = validateTargetUrl(rawUrl);
    if (!validation.ok) {
      return buildErrorResponse(validation.status, validation.error, wantsJson);
    }

    const selector = requestUrl.searchParams.get("selector")?.trim() || undefined;
    const links: LinksMode = requestUrl.searchParams.get("links") === "keep" ? "keep" : "strip";
    const render = requestUrl.searchParams.get("render") === "js" ? "js" : "fetch";
    const nocacheParam = requestUrl.searchParams.get("nocache");
    const nocache = nocacheParam === "1" || nocacheParam === "true";
    const format = wantsJson ? "json" : "markdown";

    const cache = getDefaultCache(deps.cache);
    const cacheKey = buildCacheRequest({
      normalizedUrl: validation.normalizedUrl,
      selector,
      links,
      render,
      format,
    });
    const coalesceKey = cacheKey.url;
    const ifNoneMatch = c.req.header("If-None-Match") ?? null;
    const env = c.env as Partial<Env> | undefined;
    const execCtx = getExecutionContext(c);

    const runConversion = () =>
      executeConversion({
        normalizedUrl: validation.normalizedUrl,
        selector,
        links,
        render,
        wantsJson,
        env,
      });

    if (!nocache) {
      const cached = await getCachedResponse(cache, cacheKey);
      if (cached) {
        const freshness = getCacheFreshness(cached, nowFn());
        if (freshness === "expired") {
          void cached.body?.cancel().catch(() => {});
        } else {
          if (freshness === "stale" && cache) {
            const revalidatePromise = getOrCoalesceConversion(coalesceKey, runConversion, true)
              .then(async ({ outcome, isLeader }) => {
                if (isLeader && outcome.ok) {
                  await putCachedResponse(cache, cacheKey, buildCacheableResponse(outcome, nowFn()));
                }
              })
              .catch((error) => {
                console.log(
                  JSON.stringify({
                    level: "warn",
                    message: "background SWR revalidation failed",
                    url: validation.normalizedUrl,
                    error: error instanceof Error ? error.message : String(error),
                  }),
                );
              });
            safeWaitUntil(execCtx, revalidatePromise);
          }

          const headers = new Headers(cached.headers);
          headers.delete(CACHED_AT_HEADER);
          for (const [k, v] of Object.entries(CORS_HEADERS)) {
            headers.set(k, v);
          }
          headers.set("Cache-Control", CACHE_CONTROL_HEADER);
          headers.set("Vary", "Accept");
          headers.set("X-Cache", freshness === "fresh" ? "HIT" : "STALE");

          if (wantsJson) {
            try {
              const data = (await cached.json()) as Record<string, unknown>;
              data.cached = true;
              const serialized = JSON.stringify(data);
              let etag = headers.get("ETag");
              if (!etag) {
                etag = await computeEtag(serialized);
                headers.set("ETag", etag);
              }
              headers.set("Content-Type", "application/json; charset=utf-8");
              if (matchesIfNoneMatch(ifNoneMatch, etag)) {
                return build304Response(headers);
              }
              return new Response(serialized, { status: cached.status, headers });
            } catch {
              // Fall through to re-generate if cached JSON was corrupted
            }
          } else {
            let etag = headers.get("ETag");
            if (etag) {
              if (matchesIfNoneMatch(ifNoneMatch, etag)) {
                void cached.body?.cancel().catch(() => {});
                return build304Response(headers);
              }
              return new Response(cached.body, { status: cached.status, headers });
            }

            const text = await cached.text();
            etag = await computeEtag(text);
            headers.set("ETag", etag);
            if (matchesIfNoneMatch(ifNoneMatch, etag)) {
              return build304Response(headers);
            }
            return new Response(text, { status: cached.status, headers });
          }
        }
      }
    }

    const { outcome, isLeader } = await getOrCoalesceConversion(
      coalesceKey,
      runConversion,
      !nocache,
    );

    if (!outcome.ok) {
      return buildErrorResponse(outcome.status, outcome.error, wantsJson);
    }

    if (cache && isLeader) {
      safeWaitUntil(
        execCtx,
        putCachedResponse(cache, cacheKey, buildCacheableResponse(outcome, nowFn())),
      );
    }

    const responseHeaders = buildConversionHeaders(outcome, "MISS");
    if (matchesIfNoneMatch(ifNoneMatch, outcome.etag)) {
      return build304Response(responseHeaders);
    }

    return new Response(outcome.body, { status: 200, headers: responseHeaders });
  });

  app.onError((err, c) => {
    const message = err instanceof Error ? err.message : "Internal server error";
    console.error(
      JSON.stringify({
        message: "unhandled worker error",
        error: message,
        path: new URL(c.req.url).pathname,
      }),
    );
    const wantsJson = shouldReturnJson(c.req.raw, new URL(c.req.url).searchParams.get("format"));
    return buildErrorResponse(500, "Internal server error", wantsJson);
  });

  return app;
}

export const app = createApp();

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
