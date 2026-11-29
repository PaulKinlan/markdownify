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

export type BrowserRequestDecision =
  | { allow: true }
  | { allow: false; errorCode?: "blockedbyclient" };

/**
 * Evaluates whether a browser-initiated navigation or subrequest should proceed.
 * Enforces SSRF validation on all http(s) URLs, blocks dangerous non-http(s) schemes
 * (file:, ftp:, ws:, chrome:, etc.), and drops heavy media/image/font subresources.
 */
export function shouldAllowBrowserRequest(
  rawUrl: string,
  resourceType: string,
): BrowserRequestDecision {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allow: false, errorCode: "blockedbyclient" };
  }

  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const check = validateTargetUrl(rawUrl);
    if (!check.ok) {
      return { allow: false, errorCode: "blockedbyclient" };
    }
  } else if (
    parsed.protocol !== "data:" &&
    parsed.protocol !== "blob:" &&
    rawUrl.toLowerCase() !== "about:blank"
  ) {
    return { allow: false, errorCode: "blockedbyclient" };
  }

  if (resourceType === "image" || resourceType === "media" || resourceType === "font") {
    return { allow: false };
  }

  return { allow: true };
}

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
        browser = null;
        return { ok: false, reason: "browser-timeout" };
      }

      const page = await browser.newPage();

      await page.setRequestInterception(true);
      page.on("request", (interceptedRequest) => {
        const decision = shouldAllowBrowserRequest(
          interceptedRequest.url(),
          interceptedRequest.resourceType(),
        );
        if (!decision.allow) {
          void interceptedRequest.abort(decision.errorCode).catch(() => {});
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
      if (browser) {
        void browser.close().catch(() => {});
        browser = null;
      }
      resolve({ ok: false, reason: `browser-timeout-${BROWSER_TOTAL_TIMEOUT_MS}ms` });
    }, BROWSER_TOTAL_TIMEOUT_MS);
  });

  try {
    return await Promise.race([renderPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
