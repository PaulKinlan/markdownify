import puppeteer from "@cloudflare/puppeteer";
import { validateTargetUrl } from "./ssrf";

export interface BrowserRenderResult {
  ok: true;
  html: string;
  finalUrl: string;
}

export interface BrowserRenderFailure {
  ok: false;
  reason: string;
}

const BROWSER_TOTAL_TIMEOUT_MS = 12_000;

/**
 * Renders a target webpage using Cloudflare Browser Rendering (`env.BROWSER`).
 * Applies SSRF request interception on all browser-initiated navigations/subrequests,
 * enforces a strict total timeout, and guarantees `browser.close()`.
 */
export async function renderPageWithBrowser(
  browserBinding: Fetcher | undefined,
  targetUrl: string,
): Promise<BrowserRenderResult | BrowserRenderFailure> {
  if (!browserBinding) {
    return { ok: false, reason: "browser-binding-unavailable" };
  }

  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const renderPromise = (async (): Promise<BrowserRenderResult | BrowserRenderFailure> => {
    try {
      browser = await puppeteer.launch(browserBinding as Parameters<typeof puppeteer.launch>[0]);
      if (timedOut) {
        await browser.close().catch(() => {});
        return { ok: false, reason: "browser-timeout" };
      }

      const page = await browser.newPage();

      await page.setRequestInterception(true);
      page.on("request", (interceptedRequest) => {
        const reqUrl = interceptedRequest.url();
        if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
          const check = validateTargetUrl(reqUrl);
          if (!check.ok) {
            void interceptedRequest.abort("blockedbyclient").catch(() => {});
            return;
          }
        }
        const resourceType = interceptedRequest.resourceType();
        if (resourceType === "image" || resourceType === "media" || resourceType === "font") {
          void interceptedRequest.abort().catch(() => {});
          return;
        }
        void interceptedRequest.continue().catch(() => {});
      });

      await page.goto(targetUrl, {
        waitUntil: "load",
        timeout: BROWSER_TOTAL_TIMEOUT_MS - 2000,
      });

      const finalUrl = page.url();
      const finalCheck = validateTargetUrl(finalUrl);
      if (!finalCheck.ok) {
        return { ok: false, reason: `redirect-blocked:${finalCheck.error}` };
      }

      const html = await page.content();
      return { ok: true, html, finalUrl: finalCheck.normalizedUrl };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: message };
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
        browser = null;
      }
    }
  })();

  const timeoutPromise = new Promise<BrowserRenderFailure>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve({ ok: false, reason: `browser-timeout-${BROWSER_TOTAL_TIMEOUT_MS}ms` });
    }, BROWSER_TOTAL_TIMEOUT_MS);
  });

  try {
    return await Promise.race([renderPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
