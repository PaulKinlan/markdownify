export type UrlValidationResult =
  | { ok: true; url: URL; normalizedUrl: string }
  | { ok: false; reason: "invalid" | "ssrf"; status: 400 | 403; error: string };

const MAX_URL_LENGTH = 2048;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "ip6-localhost",
  "ip6-loopback",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".arpa",
  ".localdomain",
  ".corp",
  ".lan",
  ".home",
];

/**
 * Parses a canonical dotted-quad decimal IPv4 string into an unsigned 32-bit integer.
 * Used for IPv6-embedded IPv4 literals (RFC 4291), which forbid octal/hex/shorthand forms.
 */
function parseCanonicalIPv4(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function parseIPv4Number(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(val) ? val : null;
  }
  if (part === "0x" || part === "0X") {
    return 0;
  }
  if (part.length > 1 && part.startsWith("0")) {
    if (!/^0[0-7]+$/.test(part)) return null;
    const val = Number.parseInt(part.slice(1), 8);
    return Number.isSafeInteger(val) ? val : null;
  }
  if (!/^\d+$/.test(part)) return null;
  const val = Number.parseInt(part, 10);
  return Number.isSafeInteger(val) ? val : null;
}

/**
 * Parses an IPv4 address (canonical dotted-quad, octal, hex, or shorthand forms
 * such as `127.1`, `0177.0.0.1`, `0x7f000001`, or `2130706433`) into an unsigned 32-bit integer.
 * Returns null if the string is not a valid IPv4 address.
 */
export function parseIPv4(host: string): number | null {
  if (!host) return null;
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;

  const numbers: number[] = [];
  for (const part of parts) {
    const parsed = parseIPv4Number(part);
    if (parsed === null || parsed < 0) return null;
    numbers.push(parsed);
  }

  for (let i = 0; i < numbers.length - 1; i++) {
    if (numbers[i] > 255) return null;
  }

  const lastLimit = 256 ** (5 - numbers.length);
  const last = numbers[numbers.length - 1];
  if (last >= lastLimit) return null;

  let value = last;
  for (let i = 0; i < numbers.length - 1; i++) {
    value += numbers[i] * 256 ** (3 - i);
  }
  return value >>> 0;
}

/**
 * Checks whether an unsigned 32-bit IPv4 integer falls into a blocked
 * private, loopback, link-local, CGNAT, documentation, multicast, or reserved range.
 */
export function isBlockedIPv4Int(ip: number): boolean {
  const firstOctet = ip >>> 24;
  const top16 = ip >>> 16;
  const top24 = ip >>> 8;

  if (firstOctet === 0) return true; // 0.0.0.0/8
  if (firstOctet === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if ((ip & 0xffc00000) >>> 0 === 0x64400000) return true; // 100.64.0.0/10 (CGNAT)
  if (firstOctet === 127) return true; // 127.0.0.0/8 (Loopback)
  if (top16 === 0xa9fe) return true; // 169.254.0.0/16 (Link-local / Cloud Metadata)
  if ((ip & 0xfff00000) >>> 0 === 0xac100000) return true; // 172.16.0.0/12 (RFC 1918)
  if (top24 === 0xc00000) return true; // 192.0.0.0/24 (IETF protocol)
  if (top24 === 0xc00002) return true; // 192.0.2.0/24 (TEST-NET-1, RFC 5737)
  if (top16 === 0xc0a8) return true; // 192.168.0.0/16 (RFC 1918)
  if ((ip & 0xfffe0000) >>> 0 === 0xc6120000) return true; // 198.18.0.0/15 (Benchmarking)
  if (top24 === 0xc63364) return true; // 198.51.100.0/24 (TEST-NET-2, RFC 5737)
  if (top24 === 0xcb0071) return true; // 203.0.113.0/24 (TEST-NET-3, RFC 5737)
  if (firstOctet >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved

  return false;
}

/**
 * Expands an IPv6 literal (without brackets) into 8 16-bit hextets.
 * Supports `::` compression and trailing embedded IPv4 (e.g. `::ffff:127.0.0.1`).
 */
export function parseIPv6(host: string): number[] | null {
  if (!host.includes(":")) return null;
  if (host.includes("%")) return null; // Reject zone IDs

  let working = host.toLowerCase();

  // Handle trailing dotted IPv4 embedded in IPv6 (e.g., ::ffff:127.0.0.1)
  const lastColon = working.lastIndexOf(":");
  const maybeV4 = working.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const ipv4Int = parseCanonicalIPv4(maybeV4);
    if (ipv4Int === null) return null;
    const hi = ((ipv4Int >>> 16) & 0xffff).toString(16);
    const lo = (ipv4Int & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === "") return [];
    const groups = segment.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseGroups(halves[0]);
    if (!groups || groups.length !== 8) return null;
    return groups;
  }

  const left = parseGroups(halves[0]);
  const right = parseGroups(halves[1]);
  if (!left || !right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Checks whether an IPv6 address (8 hextets) is loopback, unspecified, ULA,
 * link-local, multicast, or embeds a blocked IPv4 address.
 */
export function isBlockedIPv6(hextets: number[]): boolean {
  const isAllZeroPrefix =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0;

  // ::/96 (unspecified, loopback, and deprecated IPv4-compatible IPv6 addresses)
  if (isAllZeroPrefix && hextets[5] === 0) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (isAllZeroPrefix && hextets[5] === 0xffff) {
    const embeddedV4 = ((hextets[6] << 16) | hextets[7]) >>> 0;
    return isBlockedIPv4Int(embeddedV4);
  }

  // 100::/64 (Discard-Only Address Block, RFC 6666)
  if (hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) {
    return true;
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0
  ) {
    const embeddedV4 = ((hextets[6] << 16) | hextets[7]) >>> 0;
    return isBlockedIPv4Int(embeddedV4);
  }

  // 64:ff9b:1::/48 (NAT64 local-use)
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0x0001) {
    return true;
  }

  // 2001:db8::/32 (Documentation prefix, RFC 3849)
  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 (6to4 tunneling embedding IPv4 in hextets 1 and 2)
  if (hextets[0] === 0x2002) {
    const embeddedV4 = ((hextets[1] << 16) | hextets[2]) >>> 0;
    return isBlockedIPv4Int(embeddedV4);
  }

  // fc00::/7 (Unique Local Addresses)
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-local)
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;

  // fec0::/10 (Deprecated site-local)
  if ((hextets[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (Multicast)
  if ((hextets[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Normalizes a validated target URL by stripping its fragment and standardizing formatting.
 */
export function normalizeTargetUrl(url: URL): string {
  const normalized = new URL(url.toString());
  normalized.hash = "";
  return normalized.toString();
}

/**
 * Validates that a target URL uses http(s) and does not point to localhost,
 * internal hostnames, or private/loopback/link-local/CGNAT/metadata IP ranges.
 */
export function validateTargetUrl(rawUrl: string): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "invalid", status: 400, error: "URL parameter is empty." };
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, reason: "invalid", status: 400, error: "URL exceeds maximum allowed length." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid", status: 400, error: "Invalid URL format." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "invalid",
      status: 400,
      error: `Unsupported URL scheme "${parsed.protocol}". Only http: and https: are allowed.`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "invalid",
      status: 400,
      error: "URLs containing embedded credentials are not allowed.",
    };
  }

  const rawHost = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (!rawHost) {
    return { ok: false, reason: "invalid", status: 400, error: "URL must include a hostname." };
  }

  if (rawHost.includes("%")) {
    return {
      ok: false,
      reason: "ssrf",
      status: 403,
      error: "Blocked host: zone identifiers are not permitted.",
    };
  }

  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;

  if (
    BLOCKED_EXACT_HOSTS.has(unbracketed) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => unbracketed.endsWith(suffix))
  ) {
    return {
      ok: false,
      reason: "ssrf",
      status: 403,
      error: `Blocked host "${unbracketed}": internal and localhost targets are not allowed.`,
    };
  }

  // Check IPv6 literal
  if (unbracketed.includes(":")) {
    const hextets = parseIPv6(unbracketed);
    if (!hextets) {
      return { ok: false, reason: "invalid", status: 400, error: "Malformed IPv6 host." };
    }
    if (isBlockedIPv6(hextets)) {
      return {
        ok: false,
        reason: "ssrf",
        status: 403,
        error: `Blocked IPv6 address "${unbracketed}": loopback, link-local, and private ranges are not allowed.`,
      };
    }
    return { ok: true, url: parsed, normalizedUrl: normalizeTargetUrl(parsed) };
  }

  // Check IPv4 dotted-quad
  const ipv4Int = parseIPv4(unbracketed);
  if (ipv4Int !== null) {
    if (isBlockedIPv4Int(ipv4Int)) {
      return {
        ok: false,
        reason: "ssrf",
        status: 403,
        error: `Blocked IPv4 address "${unbracketed}": private, loopback, link-local, and CGNAT ranges are not allowed.`,
      };
    }
    return { ok: true, url: parsed, normalizedUrl: normalizeTargetUrl(parsed) };
  }

  // Reject bare single-label hostnames (e.g., http://redis or http://intranet)
  if (!unbracketed.includes(".")) {
    return {
      ok: false,
      reason: "ssrf",
      status: 403,
      error: `Blocked host "${unbracketed}": single-label internal hostnames are not allowed.`,
    };
  }

  return { ok: true, url: parsed, normalizedUrl: normalizeTargetUrl(parsed) };
}

export interface SafeFetchOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
}

export type SafeFetchResult =
  | {
      ok: true;
      finalUrl: string;
      status: number;
      contentType: string;
      bodyText: string;
      byteLength: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Reads a Response body safely with a hard upper byte limit so unbounded
 * upstream payloads cannot exhaust Worker memory.
 */
async function readResponseWithLimit(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string; byteLength: number } | { ok: false; error: string }> {
  if (!response.body) {
    return { ok: true, text: "", byteLength: 0 };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("Response exceeded maximum byte limit");
        return {
          ok: false,
          error: `Upstream response exceeded maximum allowed size of ${maxBytes} bytes.`,
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    ok: true,
    text: new TextDecoder("utf-8", { fatal: false }).decode(combined),
    byteLength: totalBytes,
  };
}

function isSupportedTextContentType(contentType: string): boolean {
  if (!contentType) return true;
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (mime === "" || mime === "text/html" || mime === "application/xhtml+xml") return true;
  if (mime === "text/markdown" || mime === "text/x-markdown" || mime === "text/plain") return true;
  if (mime === "application/xml" || mime === "text/xml") return true;
  return false;
}

/**
 * Performs an SSRF-safe HTTP GET with manual redirect inspection (max 5 hops),
 * per-request timeout, content-type validation, and bounded response streaming.
 */
export async function safeFetchWithRedirects(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const initial = validateTargetUrl(rawUrl);
  if (!initial.ok) {
    return { ok: false, status: initial.status, error: initial.error };
  }

  let currentUrl = initial.normalizedUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let response: Response;
    try {
      response = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,*/*;q=0.8",
          "User-Agent": "MarkdownifyBot/2.0 (+https://markdownify.kinlan-test.workers.dev)",
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        status: 502,
        error: `Failed to fetch target URL: ${message}`,
      };
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      // Cancel unread redirect body to avoid leaking connections
      await response.body?.cancel().catch(() => {});

      const location = response.headers.get("Location");
      if (!location) {
        return {
          ok: false,
          status: 502,
          error: `Upstream returned redirect (${response.status}) without a Location header.`,
        };
      }

      if (hop === maxRedirects) {
        return {
          ok: false,
          status: 502,
          error: `Exceeded maximum redirect limit (${maxRedirects} hops).`,
        };
      }

      let resolvedLocation: URL;
      try {
        resolvedLocation = new URL(location, currentUrl);
      } catch {
        return {
          ok: false,
          status: 502,
          error: "Upstream returned an invalid redirect Location URL.",
        };
      }

      const nextValidation = validateTargetUrl(resolvedLocation.toString());
      if (!nextValidation.ok) {
        return {
          ok: false,
          status: nextValidation.status,
          error: `Redirect blocked: ${nextValidation.error}`,
        };
      }

      currentUrl = nextValidation.normalizedUrl;
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: 502,
        error: `Upstream server responded with HTTP ${response.status} ${response.statusText}.`,
      };
    }

    const contentType = response.headers.get("Content-Type") ?? "";
    if (!isSupportedTextContentType(contentType)) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: 415,
        error: `Unsupported Content-Type "${contentType}". Expected HTML, XHTML, plain text, or Markdown.`,
      };
    }

    const contentLengthHeader = response.headers.get("Content-Length");
    if (contentLengthHeader) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          status: 413,
          error: `Upstream response Content-Length (${declaredLength} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        };
      }
    }

    const bodyResult = await readResponseWithLimit(response, maxBytes);
    if (!bodyResult.ok) {
      return { ok: false, status: 413, error: bodyResult.error };
    }

    return {
      ok: true,
      finalUrl: currentUrl,
      status: response.status,
      contentType,
      bodyText: bodyResult.text,
      byteLength: bodyResult.byteLength,
    };
  }

  return {
    ok: false,
    status: 502,
    error: `Exceeded maximum redirect limit (${maxRedirects} hops).`,
  };
}
