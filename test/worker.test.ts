import { describe, expect, it } from "vitest";
import { createApp } from "../src/worker/index";

class InMemoryCache {
  private store = new Map<string, Response>();

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    const hit = this.store.get(key);
    return hit ? hit.clone() : undefined;
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    this.store.set(key, response.clone());
  }
}

const EXAMPLE_HTML = `<!doctype html>
<html>
  <head><title>Example Domain</title></head>
  <body>
    <main>
      <h1>Example Domain</h1>
      <p>This domain is for use in illustrative examples in documents.</p>
      <p><a href="https://www.iana.org/domains/example">More information...</a></p>
    </main>
  </body>
</html>`;

describe("Markdownify Worker HTTP API", () => {
  it("serves the interactive HTML landing page at GET / when no url param is passed", async () => {
    const app = createApp();
    const res = await app.fetch(new Request("https://markdownify.kinlan-test.workers.dev/"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Markdownify Webpage");

    const assetsApp = createApp();
    const mockAssets = {
      fetch: async () =>
        new Response("<!doctype html><html><body>Vite Interactive UI</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    } as unknown as Fetcher;
    const assetsRes = await assetsApp.fetch(
      new Request("https://markdownify.kinlan-test.workers.dev/"),
      { ASSETS: mockAssets } as Env,
    );
    expect(assetsRes.status).toBe(200);
    expect(await assetsRes.text()).toContain("Vite Interactive UI");
  });

  it("returns 200 OK on /health", async () => {
    const app = createApp();
    const res = await app.fetch(new Request("https://markdownify.kinlan-test.workers.dev/health"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; service: string };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("markdownify");
  });

  it("blocks SSRF targets with 403 and rejects empty url with 400", async () => {
    const app = createApp();

    const emptyRes = await app.fetch(new Request("https://markdownify.kinlan-test.workers.dev/?url="));
    expect(emptyRes.status).toBe(400);

    const loopbackRes = await app.fetch(
      new Request("https://markdownify.kinlan-test.workers.dev/?url=http://127.0.0.1"),
    );
    expect(loopbackRes.status).toBe(403);

    const metadataRes = await app.fetch(
      new Request(
        "https://markdownify.kinlan-test.workers.dev/?url=http://169.254.169.254/latest/meta-data/",
      ),
    );
    expect(metadataRes.status).toBe(403);
  });

  it("converts HTML to Markdown, sets headers, caches responses, and supports nocache=1", async () => {
    let fetchCount = 0;
    const cache = new InMemoryCache() as unknown as Cache;

    const app = createApp({
      cache,
      fetchFn: async () => {
        fetchCount++;
        return new Response(EXAMPLE_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        waitUntilPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    // First request -> MISS
    const res1 = await app.fetch(
      new Request("https://markdownify.kinlan-test.workers.dev/?url=https://example.com"),
      {} as Env,
      ctx,
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Content-Type")).toContain("text/markdown");
    expect(res1.headers.get("X-Cache")).toBe("MISS");
    expect(res1.headers.get("X-Render-Mode")).toBe("fetch");
    const md1 = await res1.text();
    expect(md1).toContain("# Example Domain");
    expect(md1).toContain("This domain is for use in illustrative examples in documents.");
    expect(fetchCount).toBe(1);

    await Promise.all(waitUntilPromises);

    // Second request -> HIT
    const res2 = await app.fetch(
      new Request("https://markdownify.kinlan-test.workers.dev/?url=https://example.com"),
      {} as Env,
      ctx,
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-Cache")).toBe("HIT");
    expect(fetchCount).toBe(1);

    // nocache=1 -> MISS and re-fetches
    const res3 = await app.fetch(
      new Request("https://markdownify.kinlan-test.workers.dev/?url=https://example.com&nocache=1"),
      {} as Env,
      ctx,
    );
    expect(res3.status).toBe(200);
    expect(res3.headers.get("X-Cache")).toBe("MISS");
    expect(fetchCount).toBe(2);
  });

  it("supports JSON output via ?format=json or Accept: application/json", async () => {
    const app = createApp({
      fetchFn: async () =>
        new Response(EXAMPLE_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    });

    const res = await app.fetch(
      new Request(
        "https://markdownify.kinlan-test.workers.dev/?url=https://example.com&format=json&links=keep",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const json = (await res.json()) as {
      title: string;
      url: string;
      markdown: string;
      wordCount: number;
      excerpt: string;
      cached: boolean;
      mode: string;
    };
    expect(json.title).toBe("Example Domain");
    expect(json.url).toBe("https://example.com/");
    expect(json.markdown).toContain("[More information...](https://www.iana.org/domains/example)");
    expect(json.wordCount).toBeGreaterThan(5);
    expect(json.cached).toBe(false);
    expect(json.mode).toBe("fetch");
  });

  it("falls back to fetch cleanly when ?render=js is requested without a working browser binding", async () => {
    const app = createApp({
      browserRenderFn: async () => ({ ok: false, reason: "browser-binding-unavailable" }),
      fetchFn: async () =>
        new Response(EXAMPLE_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    });

    const res = await app.fetch(
      new Request(
        "https://markdownify.kinlan-test.workers.dev/?url=https://example.com&render=js&format=json",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Render-Mode")).toBe("fetch-fallback");
    const json = (await res.json()) as { mode: string };
    expect(json.mode).toBe("fetch-fallback");
  });

  it("serves machine-readable API documentation at GET /llms.txt", async () => {
    const app = createApp();
    const res = await app.fetch(new Request("https://markdownify.kinlan-test.workers.dev/llms.txt"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const text = await res.text();
    for (const token of [
      "GET /",
      "GET /health",
      "GET /llms.txt",
      "url",
      "selector",
      "links",
      "render",
      "format",
      "nocache",
      "Accept: application/json",
      "Accept: text/markdown",
      "ETag",
      "If-None-Match",
      "stale-while-revalidate",
    ]) {
      expect(text, `Expected /llms.txt to document "${token}"`).toContain(token);
    }
  });

  it("returns deterministic ETags and handles If-None-Match with 304 Not Modified", async () => {
    const cache = new InMemoryCache() as unknown as Cache;
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        waitUntilPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const app = createApp({
      cache,
      fetchFn: async () =>
        new Response(EXAMPLE_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    });

    const url = "https://markdownify.kinlan-test.workers.dev/?url=https://example.com";
    const res1 = await app.fetch(new Request(url), {} as Env, ctx);
    expect(res1.status).toBe(200);
    const etag = res1.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(res1.headers.get("Cache-Control")).toBe("public, max-age=600, stale-while-revalidate=3600");
    expect(res1.headers.get("Access-Control-Expose-Headers")).toContain("ETag");
    await res1.text();
    await Promise.all(waitUntilPromises);

    // Exact ETag match against cached HIT -> 304
    const res304Hit = await app.fetch(
      new Request(url, { headers: { "If-None-Match": etag! } }),
      {} as Env,
      ctx,
    );
    expect(res304Hit.status).toBe(304);
    expect(res304Hit.headers.get("ETag")).toBe(etag);
    expect(res304Hit.headers.get("X-Cache")).toBe("HIT");
    expect(res304Hit.headers.get("Cache-Control")).toBe(
      "public, max-age=600, stale-while-revalidate=3600",
    );
    expect(res304Hit.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res304Hit.text()).toBe("");

    // Weak ETag and multi-value If-None-Match on nocache=1 (MISS) -> 304
    const res304Miss = await app.fetch(
      new Request(`${url}&nocache=1`, {
        headers: { "If-None-Match": `"stale-tag", W/${etag!}` },
      }),
      {} as Env,
      ctx,
    );
    expect(res304Miss.status).toBe(304);
    expect(res304Miss.headers.get("X-Cache")).toBe("MISS");
    expect(res304Miss.headers.get("ETag")).toBe(etag);

    // Non-matching If-None-Match -> 200
    const res200 = await app.fetch(
      new Request(url, { headers: { "If-None-Match": '"different-etag"' } }),
      {} as Env,
      ctx,
    );
    expect(res200.status).toBe(200);
    expect(await res200.text()).toContain("# Example Domain");

    // JSON endpoint ETag + 304
    const jsonUrl = `${url}&format=json`;
    const jsonRes1 = await app.fetch(new Request(jsonUrl), {} as Env, ctx);
    expect(jsonRes1.status).toBe(200);
    const jsonEtag = jsonRes1.headers.get("ETag");
    expect(jsonEtag).toMatch(/^"[0-9a-f]{64}"$/);
    await Promise.all(waitUntilPromises);

    const jsonRes304 = await app.fetch(
      new Request(jsonUrl, { headers: { "If-None-Match": "*" } }),
      {} as Env,
      ctx,
    );
    expect(jsonRes304.status).toBe(304);
    expect(jsonRes304.headers.get("ETag")).toBe(jsonEtag);
    expect(jsonRes304.headers.get("X-Cache")).toBe("HIT");
  });

  it("coalesces concurrent identical !nocache requests into one upstream fetch with independent response bodies", async () => {
    let fetchCount = 0;
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });

    const cache = new InMemoryCache() as unknown as Cache;
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        waitUntilPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const app = createApp({
      cache,
      fetchFn: async () => {
        fetchCount++;
        await upstreamGate;
        return new Response(EXAMPLE_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    const target = "https://markdownify.kinlan-test.workers.dev/?url=https://example.com";

    // Fire 3 concurrent requests before upstream resolves
    const p1 = app.fetch(new Request(target), {} as Env, ctx);
    const p2 = app.fetch(new Request(target), {} as Env, ctx);
    const p3 = app.fetch(new Request(target), {} as Env, ctx);

    // Yield microtasks so all 3 reach in-flight coalescing
    await Promise.resolve();
    await Promise.resolve();
    releaseUpstream();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(fetchCount).toBe(1);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);

    // Every caller can read its own independent Response body
    const [b1, b2, b3] = await Promise.all([r1.text(), r2.text(), r3.text()]);
    expect(b1).toContain("# Example Domain");
    expect(b2).toBe(b1);
    expect(b3).toBe(b1);
    expect(r1.headers.get("ETag")).toBe(r2.headers.get("ETag"));

    await Promise.all(waitUntilPromises);
    expect(waitUntilPromises.length).toBe(1);

    // Subsequent nocache=1 request still performs a fresh upstream fetch
    const r4 = await app.fetch(new Request(`${target}&nocache=1`), {} as Env, ctx);
    expect(r4.status).toBe(200);
    expect(fetchCount).toBe(2);
  });

  it("supports stale-while-revalidate caching and coalesced background revalidation via ctx.waitUntil", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;
    let version = 1;
    const cache = new InMemoryCache() as unknown as Cache;

    const app = createApp({
      cache,
      nowFn: () => nowMs,
      fetchFn: async () => {
        fetchCount++;
        return new Response(
          `<!doctype html><html><head><title>Version ${version}</title></head><body><p>Body v${version}</p></body></html>`,
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      },
    });

    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        waitUntilPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const reqUrl = "https://markdownify.kinlan-test.workers.dev/?url=https://example.com";

    // t = 0: initial MISS -> caches v1
    const res1 = await app.fetch(new Request(reqUrl), {} as Env, ctx);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-Cache")).toBe("MISS");
    expect(await res1.text()).toContain("Body v1");
    expect(fetchCount).toBe(1);
    await Promise.all(waitUntilPromises.splice(0));

    // t = +300s (fresh, within 600s max-age) -> HIT, no background revalidation
    nowMs += 300_000;
    version = 2;
    const res2 = await app.fetch(new Request(reqUrl), {} as Env, ctx);
    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-Cache")).toBe("HIT");
    expect(await res2.text()).toContain("Body v1");
    expect(fetchCount).toBe(1);
    expect(waitUntilPromises.length).toBe(0);

    // t = +700s total (stale, 600s < age <= 4200s) -> returns STALE immediately & coalesces background revalidation
    nowMs += 400_000;
    const [staleA, staleB] = await Promise.all([
      app.fetch(new Request(reqUrl), {} as Env, ctx),
      app.fetch(new Request(reqUrl), {} as Env, ctx),
    ]);
    expect(staleA.status).toBe(200);
    expect(staleB.status).toBe(200);
    expect(staleA.headers.get("X-Cache")).toBe("STALE");
    expect(staleB.headers.get("X-Cache")).toBe("STALE");
    expect(await staleA.text()).toContain("Body v1");
    expect(await staleB.text()).toContain("Body v1");
    expect(waitUntilPromises.length).toBe(2);

    await Promise.all(waitUntilPromises.splice(0));
    // Background revalidation coalesced to 1 upstream fetch (total = 2)
    expect(fetchCount).toBe(2);

    // Next request sees freshly revalidated v2 as HIT
    nowMs += 1_000;
    const resFreshV2 = await app.fetch(new Request(reqUrl), {} as Env, ctx);
    expect(resFreshV2.status).toBe(200);
    expect(resFreshV2.headers.get("X-Cache")).toBe("HIT");
    expect(await resFreshV2.text()).toContain("Body v2");
    expect(fetchCount).toBe(2);

    // Advance past max-age + stale-while-revalidate (> 4200s) -> expired -> synchronous MISS
    nowMs += 4_300_000;
    version = 3;
    const resExpired = await app.fetch(new Request(reqUrl), {} as Env, ctx);
    expect(resExpired.status).toBe(200);
    expect(resExpired.headers.get("X-Cache")).toBe("MISS");
    expect(await resExpired.text()).toContain("Body v3");
    expect(fetchCount).toBe(3);
  });
});
