import { describe, expect, it } from "vite-plus/test";
import { chooseExtraction, cleanPage } from "../src/web-pages/clean.ts";

/** The fetch cleaner: fences kept, the agent→reader fallback, and the cut marker. */

const page = [
  "<html><head><title>Guide</title></head><body>",
  "<h1>Guide</h1>",
  "<p>Use the <code>vp</code> command.</p>",
  "<pre><code>const answer = 42;</code></pre>",
  "</body></html>",
].join("");

describe("read_web_page cleaner", () => {
  it("keeps fenced code blocks", () => {
    const cleaned = cleanPage(page, { url: "https://example.test/guide" });
    expect(cleaned.extraction).toBe("agent");
    expect(cleaned.markdown).toContain("```");
    expect(cleaned.markdown).toContain("const answer = 42;");
    expect(cleaned.truncated).toBe(false);
  });

  it("cuts at maxChars and marks it", () => {
    const cleaned = cleanPage(page, { url: "https://example.test/guide", maxChars: 20 });
    expect(cleaned.truncated).toBe(true);
    expect(cleaned.markdown.length).toBe(20);
  });

  it("keeps the agent output unless the reader's is far smaller", () => {
    expect(chooseExtraction(30_000, 5_000)).toBe("reader");
    expect(chooseExtraction(30_000, 20_000)).toBe("agent");
    // A near-empty reader pass is no fallback.
    expect(chooseExtraction(30_000, 0)).toBe("agent");
  });

  it("honors an explicit preset without the fallback", () => {
    const cleaned = cleanPage(page, { url: "https://example.test/guide", extract: "reader" });
    expect(cleaned.extraction).toBe("reader");
  });
});
