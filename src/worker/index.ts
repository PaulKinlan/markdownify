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
  CACHE_TTL_SECONDS,
  getCachedResponse,
  getDefaultCache,
  putCachedResponse,
} from "./cache";
import { safeFetchWithRedirects, validateTargetUrl } from "./ssrf";

export interface AppDeps {
  fetchFn?: typeof fetch;
  cache?: Cache;
  browserRenderFn?: typeof renderPageWithBrowser;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Access-Control-Expose-Headers":
    "X-Cache, X-Render-Mode, X-Word-Count, X-HTML-Bytes, X-Markdown-Bytes, X-Selector-Matched",
};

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

export function createApp(deps: AppDeps = {}) {
  const app = new Hono<{ Bindings: Env }>();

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

    if (!nocache) {
      const cached = await getCachedResponse(cache, cacheKey);
      if (cached) {
        const headers = new Headers(cached.headers);
        for (const [k, v] of Object.entries(CORS_HEADERS)) {
          headers.set(k, v);
        }
        headers.set("X-Cache", "HIT");

        if (wantsJson) {
          try {
            const data = (await cached.json()) as Record<string, unknown>;
            data.cached = true;
            headers.set("Content-Type", "application/json; charset=utf-8");
            return new Response(JSON.stringify(data), { status: cached.status, headers });
          } catch {
            // Fall through to re-generate if cached JSON was corrupted
          }
        } else {
          return new Response(cached.body, { status: cached.status, headers });
        }
      }
    }

    const env = c.env as Partial<Env> | undefined;
    const browserRenderFn = deps.browserRenderFn ?? renderPageWithBrowser;

    let mode: "fetch" | "browser" | "fetch-fallback" = "fetch";
    let html = "";
    let finalUrl = validation.normalizedUrl;
    let contentType = "text/html";
    let fallbackReason: string | undefined;

    if (render === "js") {
      const browserResult = await browserRenderFn(env?.BROWSER, validation.normalizedUrl);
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
            url: validation.normalizedUrl,
            reason: browserResult.reason,
          }),
        );
      }
    }

    if (mode !== "browser") {
      const fetchResult = await safeFetchWithRedirects(validation.normalizedUrl, {
        fetchFn: deps.fetchFn,
      });

      if (!fetchResult.ok) {
        console.error(
          JSON.stringify({
            message: "upstream fetch failed",
            url: validation.normalizedUrl,
            status: fetchResult.status,
            error: fetchResult.error,
          }),
        );
        return buildErrorResponse(fetchResult.status, fetchResult.error, wantsJson);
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
        return buildErrorResponse(400, error.message, wantsJson);
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "conversion failed",
          url: finalUrl,
          error: message,
        }),
      );
      return buildErrorResponse(500, "Failed to convert webpage to Markdown.", wantsJson);
    }

    const responseHeaders = new Headers({
      ...CORS_HEADERS,
      "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
      "X-Cache": "MISS",
      "X-Render-Mode": mode,
      "X-Word-Count": String(result.wordCount),
      "X-HTML-Bytes": String(result.htmlBytes),
      "X-Markdown-Bytes": String(result.markdownBytes),
      "X-Selector-Matched": String(result.selectorMatched),
    });

    if (fallbackReason) {
      responseHeaders.set("X-Browser-Fallback-Reason", fallbackReason.slice(0, 120));
    }

    let responseBody: string;
    if (wantsJson) {
      responseHeaders.set("Content-Type", "application/json; charset=utf-8");
      responseBody = JSON.stringify({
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
      });
    } else {
      responseHeaders.set("Content-Type", "text/markdown; charset=utf-8");
      responseBody = result.markdown;
    }

    const response = new Response(responseBody, { status: 200, headers: responseHeaders });

    if (cache) {
      let execCtx: ExecutionContext | undefined;
      try {
        execCtx = c.executionCtx;
      } catch {
        execCtx = undefined;
      }
      safeWaitUntil(execCtx, putCachedResponse(cache, cacheKey, response.clone()));
    }

    console.log(
      JSON.stringify({
        message: "markdownify conversion succeeded",
        url: finalUrl,
        mode,
        format,
        links,
        hasSelector: Boolean(selector),
        wordCount: result.wordCount,
        htmlBytes: result.htmlBytes,
        markdownBytes: result.markdownBytes,
      }),
    );

    return response;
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
