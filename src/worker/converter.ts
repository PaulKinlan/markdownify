import "./turndown-polyfills";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

export type LinksMode = "strip" | "keep";

export interface ConvertOptions {
  url: string;
  selector?: string;
  links?: LinksMode;
}

export interface ConvertResult {
  title: string;
  markdownBody: string;
  markdown: string;
  wordCount: number;
  excerpt: string;
  htmlBytes: number;
  markdownBytes: number;
  selectorMatched: boolean;
}

export class InvalidSelectorError extends Error {
  constructor(selector: string) {
    super(`Invalid CSS selector: "${selector}"`);
    this.name = "InvalidSelectorError";
  }
}

const STRIPPED_TAGS = [
  "style",
  "script",
  "noscript",
  "template",
  "svg",
  "footer",
  "iframe",
  "head",
  "img",
  "input",
] as const;

const STRIPPED_TAG_SET = new Set<string>(STRIPPED_TAGS);

const PRE_STRIP_SELECTOR = "script, style, noscript, template, svg, footer, iframe, img, input";

/**
 * Uses Cloudflare Workers' native streaming HTMLRewriter (when available) to
 * strip heavy non-content tags before DOM parsing. Keeps <head> intact so
 * <title> and <meta> tags can still be read.
 */
export async function preCleanHtmlWithRewriter(html: string): Promise<string> {
  if (typeof HTMLRewriter === "undefined") {
    return html;
  }

  try {
    const rewritten = new HTMLRewriter()
      .on(PRE_STRIP_SELECTOR, {
        element(el) {
          el.remove();
        },
      })
      .transform(new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));

    return await rewritten.text();
  } catch {
    return html;
  }
}

function resolveSafeLinkHref(rawHref: string | null, baseUrl: string): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function createTurndownService(options: { url: string; links: LinksMode }): TurndownService {
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
  });

  turndown.addRule("strip-non-content", {
    filter(node) {
      return STRIPPED_TAG_SET.has(node.nodeName.toLowerCase());
    },
    replacement() {
      return "";
    },
  });

  turndown.addRule("handle-links", {
    filter: ["a"],
    replacement(content, node) {
      const cleanText = content.replace(/\s+/g, " ").trim();
      if (!cleanText) return "";

      if (options.links === "strip") {
        return content;
      }

      const hrefAttr =
        typeof (node as { getAttribute?: (name: string) => string | null }).getAttribute ===
        "function"
          ? (node as { getAttribute: (name: string) => string | null }).getAttribute("href")
          : null;

      const safeHref = resolveSafeLinkHref(hrefAttr, options.url);
      if (!safeHref) {
        return cleanText;
      }

      // Escape closing parentheses in URL so Markdown link syntax stays valid
      const escapedHref = safeHref.replace(/\(/g, "%28").replace(/\)/g, "%29");
      return `[${cleanText}](${escapedHref})`;
    },
  });

  return turndown;
}

export function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

export function buildExcerpt(markdown: string, maxLength = 200): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (plain.length <= maxLength) return plain;

  const sliced = plain.slice(0, maxLength);
  const lastSpace = sliced.lastIndexOf(" ");
  return `${(lastSpace > 40 ? sliced.slice(0, lastSpace) : sliced).trim()}...`;
}

function extractTitle(document: Document, targetUrl: string): string {
  const titleElText = document.querySelector("title")?.textContent?.trim();
  if (titleElText) return titleElText.replace(/\s+/g, " ");

  const ogTitle = document
    .querySelector('meta[property="og:title"]')
    ?.getAttribute("content")
    ?.trim();
  if (ogTitle) return ogTitle.replace(/\s+/g, " ");

  const h1Text = document.querySelector("h1")?.textContent?.trim();
  if (h1Text) return h1Text.replace(/\s+/g, " ");

  try {
    return new URL(targetUrl).hostname;
  } catch {
    return "Untitled Page";
  }
}

/**
 * Converts HTML into clean Markdown with optional CSS selector scoping
 * and configurable link handling (`strip` by default for backwards compatibility,
 * or `keep` for clean resolved Markdown links).
 */
export async function convertHtmlToMarkdown(
  rawHtml: string,
  options: ConvertOptions,
): Promise<ConvertResult> {
  const encoder = new TextEncoder();
  const htmlBytes = encoder.encode(rawHtml).byteLength;
  const linksMode: LinksMode = options.links === "keep" ? "keep" : "strip";

  const preCleanedHtml = await preCleanHtmlWithRewriter(rawHtml);
  const { document } = parseHTML(preCleanedHtml);

  const title = extractTitle(document, options.url);

  let htmlFragment = "";
  let selectorMatched = true;

  if (options.selector) {
    let matches: NodeListOf<Element>;
    try {
      matches = document.querySelectorAll(options.selector);
    } catch {
      throw new InvalidSelectorError(options.selector);
    }

    if (matches.length === 0) {
      selectorMatched = false;
      htmlFragment = "";
    } else {
      const parts: string[] = [];
      for (const el of Array.from(matches)) {
        for (const unwanted of Array.from(el.querySelectorAll(STRIPPED_TAGS.join(",")))) {
          unwanted.remove();
        }
        parts.push(el.outerHTML);
      }
      htmlFragment = parts.join("\n");
    }
  } else {
    const root = document.body ?? document.documentElement;
    if (root) {
      for (const unwanted of Array.from(root.querySelectorAll(STRIPPED_TAGS.join(",")))) {
        unwanted.remove();
      }
      htmlFragment = root.innerHTML;
    } else {
      htmlFragment = preCleanedHtml;
    }
  }

  const turndown = createTurndownService({ url: options.url, links: linksMode });
  let rawMarkdown = "";
  if (htmlFragment) {
    const wrapper = document.createElement("x-turndown");
    wrapper.innerHTML = htmlFragment;
    rawMarkdown = turndown.turndown(wrapper as unknown as TurndownService.Node);
  }
  const markdownBody = rawMarkdown.replace(/\n{3,}/g, "\n\n").trim();

  const markdown = markdownBody ? `# ${title}\n\n${markdownBody}` : `# ${title}\n\n`;
  const markdownBytes = encoder.encode(markdown).byteLength;

  return {
    title,
    markdownBody,
    markdown,
    wordCount: countWords(markdownBody || title),
    excerpt: buildExcerpt(markdownBody),
    htmlBytes,
    markdownBytes,
    selectorMatched,
  };
}

/**
 * Wraps plain-text or pre-rendered Markdown responses into the same ConvertResult
 * metadata shape without stripping content.
 */
export function convertPlainTextToResult(
  text: string,
  options: { url: string; contentType: string },
): ConvertResult {
  const encoder = new TextEncoder();
  const htmlBytes = encoder.encode(text).byteLength;
  const trimmed = text.trim();

  const isMarkdown = options.contentType.toLowerCase().includes("markdown");
  let title = "Document";
  try {
    title = new URL(options.url).hostname;
  } catch {
    title = "Document";
  }

  let markdown = trimmed;
  if (isMarkdown) {
    const headingMatch = trimmed.match(/^#\s+(.+)$/m);
    if (headingMatch) {
      title = headingMatch[1].trim();
    }
  } else if (!trimmed.startsWith("# ")) {
    markdown = `# ${title}\n\n${trimmed}`;
  }

  const markdownBytes = encoder.encode(markdown).byteLength;

  return {
    title,
    markdownBody: trimmed,
    markdown,
    wordCount: countWords(trimmed),
    excerpt: buildExcerpt(trimmed),
    htmlBytes,
    markdownBytes,
    selectorMatched: true,
  };
}
