# Markdownify Webpage

Cloudflare Workers migration and modernization of [`paulkinlan/markdownify_webpage`](https://markdownifyurl.val.run/).

## Staging URL

- **Workers.dev:** `https://markdownify.kinlan-test.workers.dev`
- **Val Town cutover readiness:** Ready to point `markdownifyurl.val.run` redirect to `https://markdownify.kinlan-test.workers.dev` once verified. (Redirect intentionally not set yet.)

## Features

- **Backwards-compatible API:** `GET /?url=<target>` returns `# <title>\n\n<markdown>` with `Content-Type: text/markdown; charset=utf-8`.
- **Service Binding ready:** Exports standard `fetch` handler (`export default { fetch: app.fetch }`) for both HTTP and Cloudflare Worker Service Bindings (e.g. `veo-feed`).
- **Optional query parameters:**
  - `selector=<css>`: Scope extraction to matching CSS elements.
  - `links=strip|keep`: Unwrap links (default `strip`, matching original val) or emit resolved `[text](url)` Markdown links (`keep`).
  - `format=json` (or `Accept: application/json`): Returns `{ title, url, markdown, wordCount, excerpt, htmlBytes, markdownBytes, selectorMatched, cached, mode }`.
  - `render=js`: Uses Cloudflare Browser Rendering (`env.BROWSER`) for JS-heavy pages, automatically falling back to standard fetch (`mode: "fetch-fallback"`) if unavailable or timed out.
  - `nocache=1`: Bypasses reading from the Cloudflare Cache API.
- **SSRF Protection:** Strict `http:`/`https:` scheme validation, blocks `localhost`, `.local`/`.internal` domains, single-label hosts, private/loopback/link-local/CGNAT/metadata IPv4 & IPv6 ranges, and validates every manual redirect hop (max 5 hops) with bounded response streaming (5 MiB limit).
- **Edge Caching:** Uses Cloudflare `caches.default` (10-minute TTL) keyed by normalized URL and options, exposing `X-Cache: HIT | MISS`.
- **Interactive Web UI:** Accessible landing page at `GET /` (when `?url=` is omitted) with live Markdown preview (sanitized via DOMPurify), raw Markdown, JSON metadata, word count & byte-savings stats, 1-click copy/download, dynamic `curl` examples, and `light-dark()` theme support.

## Development, Testing & Deployment

```bash
npm install
npm run typecheck
npm test
npm run dev
npm run build
npx --no-install wrangler deploy
```
