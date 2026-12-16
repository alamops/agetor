import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { GH_MD_REHYPE_PLUGINS } from "./gh-markdown.ts";

function render(markdown: string): string {
  return renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={GH_MD_REHYPE_PLUGINS}>
      {markdown}
    </ReactMarkdown>,
  );
}

describe("GitHub comment markdown/HTML pipeline", () => {
  test("dropping in raw HTML does not swallow the surrounding markdown", () => {
    const html = render("**Before**\n\n<details>\n<summary>Review details</summary>\n\nBody text\n</details>\n\n**After**");
    expect(html).toContain("<strong>Before</strong>");
    expect(html).toContain("<strong>After</strong>");
    expect(html).toContain("<details>");
    expect(html).toContain("Review details");
    expect(html).toContain("Body text");
  });

  test("HTML comments are hidden, and the markdown around them still renders", () => {
    const html = render("Visible before <!-- reviewer-only note --> visible after");
    expect(html).toContain("Visible before");
    expect(html).toContain("visible after");
    expect(html).not.toContain("reviewer-only note");
    expect(html).not.toContain("&lt;!--");
  });

  test("a full HTML-comment block between paragraphs leaves both paragraphs", () => {
    const html = render("First paragraph.\n\n<!--\nhidden\n-->\n\nSecond paragraph.");
    expect(html).toContain("First paragraph.");
    expect(html).toContain("Second paragraph.");
    expect(html).not.toContain("hidden");
  });

  test("sanitizes active markup out of third-party comments", () => {
    const html = render('<script>alert("x")</script><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">link</a>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
  });
});
