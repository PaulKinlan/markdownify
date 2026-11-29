import DOMPurify from "dompurify";
import { marked } from "marked";

interface ApiConversionPayload {
  title: string;
  url: string;
  markdown: string;
  wordCount: number;
  excerpt: string;
  htmlBytes: number;
  markdownBytes: number;
  selectorMatched: boolean;
  cached: boolean;
  mode: string;
}

const form = document.getElementById("convert-form") as HTMLFormElement;
const urlInput = document.getElementById("url-input") as HTMLInputElement;
const selectorInput = document.getElementById("selector-input") as HTMLInputElement;
const optLinks = document.getElementById("opt-links") as HTMLInputElement;
const optJson = document.getElementById("opt-json") as HTMLInputElement;
const optRender = document.getElementById("opt-render") as HTMLInputElement;
const optNocache = document.getElementById("opt-nocache") as HTMLInputElement;
const submitBtn = document.getElementById("submit-btn") as HTMLButtonElement;

const urlError = document.getElementById("url-error") as HTMLElement;
const statusBanner = document.getElementById("status-banner") as HTMLElement;
const resultSection = document.getElementById("result-section") as HTMLElement;
const resultMeta = document.getElementById("result-meta") as HTMLElement;

const statWords = document.getElementById("stat-words") as HTMLElement;
const statSavings = document.getElementById("stat-savings") as HTMLElement;
const statCache = document.getElementById("stat-cache") as HTMLElement;
const statMode = document.getElementById("stat-mode") as HTMLElement;

const previewPanel = document.getElementById("panel-preview") as HTMLElement;
const rawOutput = document.getElementById("raw-output") as HTMLElement;
const jsonOutput = document.getElementById("json-output") as HTMLElement;
const copyMdBtn = document.getElementById("copy-md-btn") as HTMLButtonElement;
const downloadMdBtn = document.getElementById("download-md-btn") as HTMLButtonElement;
const openApiLink = document.getElementById("open-api-link") as HTMLAnchorElement;
const curlExample = document.getElementById("curl-example") as HTMLElement;
const copyCurlBtn = document.getElementById("copy-curl-btn") as HTMLButtonElement;
const copyFeedback = document.getElementById("copy-feedback") as HTMLElement;

const themeToggleBtn = document.getElementById("theme-toggle") as HTMLButtonElement;
const themeToggleLabel = document.getElementById("theme-toggle-label") as HTMLElement;

const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
const panels = Array.from(document.querySelectorAll<HTMLElement>('[role="tabpanel"]'));

let latestMarkdown = "";
let latestTitle = "webpage";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildApiQueryString(includeFormatOverride?: "json" | "markdown"): string {
  const params = new URLSearchParams();
  const targetUrl = urlInput.value.trim() || "https://example.com";
  params.set("url", targetUrl);

  const selector = selectorInput.value.trim();
  if (selector) params.set("selector", selector);
  if (optLinks.checked) params.set("links", "keep");
  if (includeFormatOverride === "json" || (!includeFormatOverride && optJson.checked)) {
    params.set("format", "json");
  }
  if (optRender.checked) params.set("render", "js");
  if (optNocache.checked) params.set("nocache", "1");

  return `/?${params.toString()}`;
}

function updateCurlAndApiLink(): void {
  const apiPath = buildApiQueryString();
  const fullUrl = `${window.location.origin}${apiPath}`;
  openApiLink.href = apiPath;
  curlExample.textContent = `curl -sS "${fullUrl}"`;
}

function showStatus(tone: "info" | "success" | "error", message: string): void {
  statusBanner.dataset.tone = tone;
  statusBanner.textContent = message;
  statusBanner.hidden = false;
}

function showUrlError(message: string): void {
  urlError.textContent = message;
  urlError.hidden = false;
  urlInput.setAttribute("aria-invalid", "true");
}

function clearUrlError(): void {
  urlError.textContent = "";
  urlError.hidden = true;
  urlInput.removeAttribute("aria-invalid");
}

function activateTab(nextTab: HTMLButtonElement): void {
  for (const tab of tabs) {
    const selected = tab === nextTab;
    tab.setAttribute("aria-selected", selected ? "true" : "false");
    tab.tabIndex = selected ? 0 : -1;
  }

  for (const panel of panels) {
    const panelId = nextTab.getAttribute("aria-controls");
    panel.hidden = panel.id !== panelId;
  }
}

for (let i = 0; i < tabs.length; i++) {
  const tab = tabs[i];
  tab.addEventListener("click", () => activateTab(tab));
  tab.addEventListener("keydown", (event) => {
    let targetIndex = -1;
    if (event.key === "ArrowRight") targetIndex = (i + 1) % tabs.length;
    else if (event.key === "ArrowLeft") targetIndex = (i - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") targetIndex = 0;
    else if (event.key === "End") targetIndex = tabs.length - 1;

    if (targetIndex >= 0) {
      event.preventDefault();
      tabs[targetIndex].focus();
      activateTab(tabs[targetIndex]);
    }
  });
}

function announce(message: string): void {
  copyFeedback.textContent = message;
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    announce(`${label} copied to clipboard.`);
    showStatus("success", `${label} copied to clipboard.`);
  } catch {
    announce(`Unable to copy ${label}.`);
    showStatus("error", `Clipboard permission denied while copying ${label}.`);
  }
}

copyMdBtn.addEventListener("click", () => {
  if (latestMarkdown) void copyText(latestMarkdown, "Markdown");
});

copyCurlBtn.addEventListener("click", () => {
  void copyText(curlExample.textContent ?? "", "curl command");
});

downloadMdBtn.addEventListener("click", () => {
  if (!latestMarkdown) return;
  const slug =
    latestTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "webpage";
  const blob = new Blob([latestMarkdown], { type: "text/markdown; charset=utf-8" });
  const blobUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = blobUrl;
  anchor.download = `${slug}.md`;
  anchor.click();
  URL.revokeObjectURL(blobUrl);
});

for (const chip of document.querySelectorAll<HTMLButtonElement>("[data-example-url]")) {
  chip.addEventListener("click", () => {
    urlInput.value = chip.dataset.exampleUrl ?? "";
    selectorInput.value = chip.dataset.exampleSelector ?? "";
    clearUrlError();
    updateCurlAndApiLink();
    form.requestSubmit();
  });
}

urlInput.addEventListener("input", () => {
  clearUrlError();
  updateCurlAndApiLink();
});

for (const control of [selectorInput, optLinks, optJson, optRender, optNocache]) {
  control.addEventListener("change", updateCurlAndApiLink);
  control.addEventListener("input", updateCurlAndApiLink);
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearUrlError();

  const rawUrl = urlInput.value.trim();
  if (!rawUrl) {
    showUrlError("Please enter a webpage URL to convert.");
    urlInput.focus();
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    showUrlError("Please enter a valid URL starting with http:// or https://.");
    urlInput.focus();
    return;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    showUrlError("Only http:// and https:// URLs are supported.");
    urlInput.focus();
    return;
  }

  updateCurlAndApiLink();
  submitBtn.disabled = true;
  submitBtn.textContent = "Converting...";
  showStatus("info", `Fetching and converting ${parsed.hostname}...`);

  try {
    const apiPath = buildApiQueryString("json");
    const response = await fetch(apiPath, {
      headers: { Accept: "application/json" },
    });

    const data = (await response.json()) as ApiConversionPayload & { error?: string };
    if (!response.ok) {
      const errMsg = data.error || `Request failed with HTTP ${response.status}`;
      showStatus("error", errMsg);
      return;
    }

    const cacheHeader = response.headers.get("X-Cache") ?? (data.cached ? "HIT" : "MISS");
    const renderMode = response.headers.get("X-Render-Mode") ?? data.mode;

    latestMarkdown = data.markdown;
    latestTitle = data.title || "webpage";

    const rawHtmlPreview = await marked.parse(data.markdown);
    previewPanel.innerHTML = DOMPurify.sanitize(rawHtmlPreview);
    rawOutput.textContent = data.markdown;
    jsonOutput.textContent = JSON.stringify(data, null, 2);

    const savingsPct =
      data.htmlBytes > 0
        ? Math.round(((data.htmlBytes - data.markdownBytes) / data.htmlBytes) * 100)
        : 0;

    statWords.textContent = `${data.wordCount.toLocaleString()} words`;
    statSavings.textContent = `${formatBytes(data.htmlBytes)} → ${formatBytes(data.markdownBytes)} (${savingsPct}% smaller)`;
    statCache.textContent = cacheHeader;
    statMode.textContent = renderMode;
    resultMeta.textContent = `${data.title} — ${data.url}`;

    resultSection.hidden = false;

    if (optJson.checked) {
      activateTab(tabs[2]);
    } else {
      activateTab(tabs[0]);
    }

    const selectorNote = data.selectorMatched
      ? ""
      : " Note: CSS selector matched 0 elements on this page.";
    showStatus("success", `Converted ${data.url} (${cacheHeader}, ${renderMode}).${selectorNote}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showStatus("error", `Network error: ${message}`);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Convert to Markdown";
  }
});

// Two-state color-scheme toggle (system vs opposite pinned scheme)
const systemDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function syncThemeUi(): void {
  const saved = localStorage.getItem("color-scheme");
  const systemIsDark = systemDarkQuery.matches;
  const effectiveDark = saved ? saved === "dark" : systemIsDark;

  themeToggleBtn.setAttribute("aria-pressed", saved ? "true" : "false");
  themeToggleLabel.textContent = effectiveDark ? "Use light theme" : "Use dark theme";
}

themeToggleBtn.addEventListener("click", () => {
  const saved = localStorage.getItem("color-scheme");
  const systemIsDark = systemDarkQuery.matches;
  const meta = document.querySelector('meta[name="color-scheme"]');

  if (saved) {
    localStorage.removeItem("color-scheme");
    if (meta) meta.setAttribute("content", "light dark");
    delete document.documentElement.dataset.theme;
  } else {
    const opposite = systemIsDark ? "light" : "dark";
    localStorage.setItem("color-scheme", opposite);
    if (meta) meta.setAttribute("content", opposite);
    document.documentElement.dataset.theme = opposite;
  }

  syncThemeUi();
});

systemDarkQuery.addEventListener("change", syncThemeUi);
syncThemeUi();
updateCurlAndApiLink();
