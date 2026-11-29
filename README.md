# Markdownify

A fast webpage-to-Markdown conversion API and interactive web studio built on **Cloudflare Workers**, **Cloudflare Browser Rendering**, and **Workers Static Assets**. Fetch any public webpage and convert it into clean, structured Markdown (or JSON with word-count and byte-savings metadata), with optional CSS selector scoping, JavaScript rendering via headless Chromium, strict SSRF protection, and 10-minute edge caching.

**Live:** [https://markdownify.kinlan-test.workers.dev](https://markdownify.kinlan-test.workers.dev)

## Features

- **Clean Markdown & JSON Output:** `GET /?url=<target>` returns `# <title>\n\n<markdown>` as `text/markdown; charset=utf-8` (or structured JSON with `format=json` / `Accept: application/json`), plus pass-through handling for upstream `text/markdown` and `text/plain` resources.
- **Optional Headless Browser Rendering (`render=js`):** Renders JavaScript-heavy single-page apps with Cloudflare Browser Rendering (`@cloudflare/puppeteer` + `BROWSER` binding) under a strict 12-second timeout and request interception, automatically falling back to standard fetch (`X-Render-Mode: fetch-fallback`) if unavailable or timed out.
- **Flexible Extraction Controls:** Scope output with CSS selectors (`selector=article`), keep or unwrap hyperlinks (`links=keep|strip`), and bypass cache reads on demand (`nocache=1`).
- **Strict SSRF Protection:** Enforces `http:`/`https:` schemes, rejects `localhost`, `.local`/`.internal` domains, single-label hosts, private/loopback/link-local/CGNAT/metadata IPv4 and IPv6 ranges, validates every redirect hop manually (up to 5 hops), blocks unsafe subrequests during Browser Rendering, and caps response reads at 5 MiB.
- **Edge Caching, SWR, ETag & Coalescing:** Caches responses (`Cache-Control: public, max-age=600, stale-while-revalidate=3600`) in Cloudflare `caches.default` keyed by normalized URL and options, supports `ETag` / `If-None-Match` (`304 Not Modified`), revalidates stale entries in the background via `ctx.waitUntil`, coalesces concurrent identical `!nocache` requests in-isolate, and exposes `ETag`, `X-Cache` (`MISS`, `HIT`, `STALE`), `X-Render-Mode`, `X-Word-Count`, `X-HTML-Bytes`, `X-Markdown-Bytes`, and `X-Selector-Matched` headers with permissive CORS.
- **LLM-Friendly Discovery (`GET /llms.txt`):** Machine-readable API specification for AI agents and crawlers.
- **Service Binding Ready:** Exports a standard `fetch` handler so sibling Workers on the same Cloudflare account (such as `veo-feed`) can call Markdownify over internal Service Bindings with zero public-internet latency.
- **Interactive Web Studio (`GET /`):** Accessible UI when `?url=` is omitted, with DOMPurify-sanitized live Markdown preview, raw Markdown view, JSON inspector, byte-reduction stats, one-click copy/download, and generated `curl` snippets.

## Architecture & Cloudflare Bindings

Built with Hono, `linkedom`, `turndown`, `@cloudflare/puppeteer`, and Vite (`@cloudflare/vite-plugin`).

| Resource | Binding | Configuration | Purpose |
| --- | --- | --- | --- |
| **Browser Rendering** | `BROWSER` | `browser.binding` | Optional headless Chromium rendering for `render=js` requests |
| **Static Assets** | `ASSETS` | `run_worker_first: ["/", "/health", "/llms.txt"]` | Serves Vite-built interactive landing page when `?url=` is omitted |
| **Cache API** | `caches.default` | 600s TTL + 3600s SWR | Caches converted Markdown/JSON responses at the edge |
| **Observability** | — | `observability.logs` | Structured JSON conversion metrics and error logs |

### Project Structure

```text
├── index.html                        # Interactive web UI shell
├── src/
│   ├── client/                       # Frontend controller, preview renderer & CSS
│   └── worker/
│       ├── index.ts                  # Hono HTTP Worker entrypoint
│       ├── converter.ts              # LinkeDOM + Turndown HTML-to-Markdown pipeline
│       ├── browser.ts                # Cloudflare Browser Rendering adapter (SSRF-guarded)
│       ├── cache.ts                  # Edge Cache API helpers
│       ├── ssrf.ts                   # URL/IP/redirect SSRF validator & bounded fetcher
│       └── turndown-polyfills.ts     # Workers runtime DOM helpers for Turndown
└── test/                             # Vitest suites (converter, SSRF, Worker routes)
```

## API Reference

### Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/` | Interactive web UI (when `?url=` is omitted) |
| `GET` | `/?url=<encoded-url>` | Converts the target public webpage to Markdown or JSON |
| `GET` | `/health` | Returns `{ ok: true, service: "markdownify", browserAvailable }` |
| `GET` | `/llms.txt` | Machine-readable API documentation for LLMs and agents |
| `OPTIONS` | `*` | CORS preflight (`204`) |

### Query Parameters (`GET /?url=...`)

| Parameter | Default | Description |
| --- | --- | --- |
| `url` | *(required for conversion)* | Public `http:` or `https:` webpage URL |
| `selector` | *(full page)* | CSS selector to scope extraction (e.g. `article`, `main`, `.post-content`) |
| `links` | `strip` | `strip` unwraps anchor tags to plain text; `keep` emits resolved `[text](url)` Markdown links |
| `format` | `markdown` | `markdown` (`md`) or `json` (also inferred from `Accept: application/json`) |
| `render` | `fetch` | Set `render=js` to render with Cloudflare Browser Rendering before conversion |
| `nocache` | `0` | Set `1` or `true` to bypass Cache API read |

### Examples

```bash
# Convert a webpage to Markdown
curl "https://markdownify.kinlan-test.workers.dev/?url=https%3A%2F%2Fexample.com"

# Extract only <main>, preserve links, and return JSON metadata
curl "https://markdownify.kinlan-test.workers.dev/?url=https%3A%2F%2Fexample.com&selector=main&links=keep&format=json"

# Render a JS-heavy SPA with Cloudflare Browser Rendering
curl "https://markdownify.kinlan-test.workers.dev/?url=https%3A%2F%2Fexample.com&render=js"
```

### Calling via Cloudflare Service Binding

In a consuming Worker's `wrangler.jsonc`:

```jsonc
{
  "services": [
    { "binding": "MARKDOWNIFY", "service": "markdownify" }
  ]
}
```

```ts
const res = await env.MARKDOWNIFY.fetch(
  `https://markdownify/?url=${encodeURIComponent(targetUrl)}&links=keep`,
);
const markdown = await res.text();
```

## Configuration

Markdownify requires **no secrets or environment variables** out of the box. Cloudflare Browser Rendering (`BROWSER`) and Static Assets (`ASSETS`) are bound directly in `wrangler.jsonc`.

## Local Development, Testing & Deployment

```bash
npm install

# Local Vite + Cloudflare Workers dev server
npm run dev

# Verification
npm run typecheck    # TypeScript check (tsc --noEmit)
npm test             # Run Vitest unit & route tests
npm run cf-typegen   # Regenerate worker-configuration.d.ts
```

### Deployment

```bash
npm run build        # Build static assets + Worker bundle
npm run deploy       # Build and deploy to Cloudflare Workers
```
