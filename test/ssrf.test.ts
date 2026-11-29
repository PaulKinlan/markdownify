import { describe, expect, it } from "vitest";
import {
  isBlockedIPv4Int,
  isBlockedIPv6,
  parseIPv4,
  parseIPv6,
  safeFetchWithRedirects,
  validateTargetUrl,
} from "../src/worker/ssrf";

describe("validateTargetUrl", () => {
  it("accepts public http and https URLs and strips hash fragments", () => {
    const res = validateTargetUrl("https://example.com/path?a=1#section");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.normalizedUrl).toBe("https://example.com/path?a=1");
    }
  });

  it("rejects empty, malformed, and non-http(s) URLs", () => {
    expect(validateTargetUrl("").ok).toBe(false);
    expect(validateTargetUrl("not-a-url").ok).toBe(false);
    expect(validateTargetUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateTargetUrl("ftp://example.com/file").ok).toBe(false);
    expect(validateTargetUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateTargetUrl("https://user:pass@example.com/").ok).toBe(false);
  });

  it("blocks localhost, internal domains, and single-label hostnames", () => {
    for (const url of [
      "http://localhost",
      "http://localhost:3000/test",
      "http://sub.localhost/api",
      "http://printer.local",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://service.internal/health",
      "http://redis:6379",
    ]) {
      const res = validateTargetUrl(url);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(403);
      }
    }
  });

  it("blocks private, loopback, link-local, metadata, and CGNAT IPv4 addresses", () => {
    const blocked = [
      "http://127.0.0.1",
      "http://127.0.1.1:8080/foo",
      "http://127.1",
      "http://2130706433",
      "http://0x7f000001",
      "http://10.0.0.1",
      "http://10.255.255.254",
      "http://172.16.0.1",
      "http://172.31.255.254",
      "http://192.168.0.1",
      "http://192.168.1.254",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1",
      "http://100.127.255.254",
      "http://0.0.0.0",
    ];
    for (const url of blocked) {
      const res = validateTargetUrl(url);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
      if (!res.ok) expect(res.status).toBe(403);
    }
  });

  it("allows public IPv4 addresses just outside private/CGNAT boundaries", () => {
    expect(validateTargetUrl("http://172.15.255.254").ok).toBe(true);
    expect(validateTargetUrl("http://172.32.0.1").ok).toBe(true);
    expect(validateTargetUrl("http://100.63.255.254").ok).toBe(true);
    expect(validateTargetUrl("http://100.128.0.1").ok).toBe(true);
    expect(validateTargetUrl("http://93.184.216.34").ok).toBe(true);
  });

  it("blocks IPv6 loopback, ULA, link-local, and IPv4-mapped private addresses", () => {
    const blocked = [
      "http://[::1]/",
      "http://[::]/",
      "http://[fc00::1]/",
      "http://[fd12:3456:789a::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:10.0.0.5]/",
    ];
    for (const url of blocked) {
      const res = validateTargetUrl(url);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }

    expect(validateTargetUrl("http://[2606:4700:4700::1111]/").ok).toBe(true);
  });

  it("parses IPv4 and IPv6 helpers accurately", () => {
    const loopback = parseIPv4("127.0.0.1");
    expect(loopback).not.toBeNull();
    expect(isBlockedIPv4Int(loopback!)).toBe(true);

    const v6 = parseIPv6("fe80::1");
    expect(v6).not.toBeNull();
    expect(isBlockedIPv6(v6!)).toBe(true);
  });
});

describe("safeFetchWithRedirects", () => {
  it("follows valid public redirects up to 5 hops", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (input) => {
      calls++;
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://example.com/start") {
        return new Response(null, {
          status: 302,
          headers: { Location: "/final" },
        });
      }
      return new Response("<html><title>Final</title><body><p>OK</p></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    };

    const res = await safeFetchWithRedirects("https://example.com/start", { fetchFn: mockFetch });
    expect(calls).toBe(2);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.finalUrl).toBe("https://example.com/final");
      expect(res.bodyText).toContain("<title>Final</title>");
    }
  });

  it("blocks redirects targeting private or metadata IPs", async () => {
    const mockFetch: typeof fetch = async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      });
    };

    const res = await safeFetchWithRedirects("https://example.com/evil", { fetchFn: mockFetch });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
      expect(res.error).toContain("Redirect blocked");
    }
  });

  it("rejects excessive redirect loops (> 5 hops)", async () => {
    let hop = 0;
    const mockFetch: typeof fetch = async () => {
      hop++;
      return new Response(null, {
        status: 302,
        headers: { Location: `https://example.com/hop-${hop}` },
      });
    };

    const res = await safeFetchWithRedirects("https://example.com/hop-0", { fetchFn: mockFetch });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(502);
      expect(res.error).toContain("maximum redirect limit");
    }
  });

  it("rejects binary content-types and oversized payloads", async () => {
    const pdfFetch: typeof fetch = async () =>
      new Response("%PDF-1.4", {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });

    const pdfRes = await safeFetchWithRedirects("https://example.com/doc.pdf", {
      fetchFn: pdfFetch,
    });
    expect(pdfRes.ok).toBe(false);
    if (!pdfRes.ok) expect(pdfRes.status).toBe(415);

    const bigFetch: typeof fetch = async () =>
      new Response("x".repeat(200), {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });

    const bigRes = await safeFetchWithRedirects("https://example.com/big", {
      fetchFn: bigFetch,
      maxBytes: 100,
    });
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.status).toBe(413);
  });
});
