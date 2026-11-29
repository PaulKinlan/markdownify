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
});
