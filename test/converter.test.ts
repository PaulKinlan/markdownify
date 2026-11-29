import { describe, expect, it } from "vitest";
import { convertHtmlToMarkdown, InvalidSelectorError } from "../src/worker/converter";

const SAMPLE_HTML = `<!doctype html>
<html>
  <head>
    <title>Example Article</title>
    <style>body { color: red; }</style>
    <script>console.log("ignore me");</script>
  </head>
  <body>
    <header><nav><a href="/home">Home</a></nav></header>
    <main>
      <article class="post">
        <h2>Section One</h2>
        <p>Hello <a href="/docs/guide">read the guide</a> and <a href="javascript:alert(1)">click</a>.</p>
        <img src="/pic.png" alt="ignored" />
        <input type="text" value="ignored" />
      </article>
    </main>
    <footer>Copyright 2026</footer>
  </body>
</html>`;

describe("convertHtmlToMarkdown", () => {
  it("produces clean markdown with stripped links by default (backwards compatible)", async () => {
    const result = await convertHtmlToMarkdown(SAMPLE_HTML, {
      url: "https://example.com/blog/post",
    });

    expect(result.title).toBe("Example Article");
    expect(result.markdown.startsWith("# Example Article\n\n")).toBe(true);
    expect(result.markdown).toContain("## Section One");
    expect(result.markdown).toContain("Hello read the guide and click.");
    expect(result.markdown).not.toContain("https://example.com/docs/guide");
    expect(result.markdown).not.toContain("ignore me");
    expect(result.markdown).not.toContain("color: red");
    expect(result.markdown).not.toContain("Copyright 2026");
    expect(result.wordCount).toBeGreaterThan(5);
    expect(result.htmlBytes).toBeGreaterThan(result.markdownBytes);
  });

  it("keeps and resolves safe http(s) links when links=keep, while stripping javascript: links", async () => {
    const result = await convertHtmlToMarkdown(SAMPLE_HTML, {
      url: "https://example.com/blog/post",
      links: "keep",
    });

    expect(result.markdown).toContain("[read the guide](https://example.com/docs/guide)");
    expect(result.markdown).not.toContain("javascript:alert");
    expect(result.markdown).toContain("and click.");
  });

  it("scopes conversion when a CSS selector is provided", async () => {
    const result = await convertHtmlToMarkdown(SAMPLE_HTML, {
      url: "https://example.com/blog/post",
      selector: "article.post",
      links: "keep",
    });

    expect(result.selectorMatched).toBe(true);
    expect(result.markdown).toContain("## Section One");
    expect(result.markdown).not.toContain("[Home]");
  });

  it("reports selectorMatched=false when selector matches zero elements and throws on invalid selector", async () => {
    const empty = await convertHtmlToMarkdown(SAMPLE_HTML, {
      url: "https://example.com/blog/post",
      selector: ".does-not-exist",
    });
    expect(empty.selectorMatched).toBe(false);
    expect(empty.markdown).toBe("# Example Article\n\n");

    await expect(
      convertHtmlToMarkdown(SAMPLE_HTML, {
        url: "https://example.com/blog/post",
        selector: "div[[[invalid",
      }),
    ).rejects.toBeInstanceOf(InvalidSelectorError);
  });
});
