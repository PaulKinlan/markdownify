// turndown.browser.es.js checks `window.ActiveXObject` during top-level module
// evaluation when `document` is absent (such as in Cloudflare Workers).
if (typeof globalThis.window === "undefined") {
  Object.defineProperty(globalThis, "window", {
    value: globalThis,
    configurable: true,
    writable: true,
  });
}
