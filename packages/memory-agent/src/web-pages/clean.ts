import { Function as EffectFunction } from "effect";
import { htmlToMarkdown, presetExtractors } from "webforai";

/** webforai extract presets `read_web_page` can run (webforai `ExtractorPreset`). */
export type ExtractPreset = "none" | "minimal" | "reader" | "agent";

export interface CleanPageOptions {
  /** The page URL; relative links resolve against it. */
  readonly url: string;
  /** webforai extraction preset, "agent" by default. */
  readonly extract?: ExtractPreset;
  /** Longest Markdown returned; longer output is cut and marked. */
  readonly maxChars?: number;
}

export interface CleanedPage {
  readonly markdown: string;
  /** The preset whose output was kept: "agent" unless the fallback chose "reader". */
  readonly extraction: ExtractPreset;
  readonly truncated: boolean;
}

/**
 * agent output above this many characters gets a reader pass. The agent preset keeps a Links
 * section that swells navigation-heavy documentation sites (the fetch bench: an MDN page came out
 * 32k as agent against 12k as reader), so only large outputs are worth the second conversion.
 */
const readerCheckChars = 24_000;

/** The reader output wins only when the agent's is over this multiple of it. */
const readerAdvantage = 2;

/** Smallest reader output worth switching to; a near-empty reader pass is no fallback. */
const readerFloorChars = 200;

/**
 * The deterministic fallback between the two presets. On navigation-heavy pages the agent output
 * doubles the reader's from its Links section; on content pages (forums, comment threads) the
 * reader stays close behind and the agent's links remain useful.
 */
export const chooseExtraction: {
  (agentChars: number, readerChars: number): ExtractPreset;
  (readerChars: number): (agentChars: number) => ExtractPreset;
} & typeof chooseExtractionBody = EffectFunction.dual(2, chooseExtractionBody);

function chooseExtractionBody(agentChars: number, readerChars: number): ExtractPreset {
  return readerChars >= readerFloorChars && agentChars > readerChars * readerAdvantage
    ? "reader"
    : "agent";
}

const convert = (html: string, url: string, preset: ExtractPreset) => {
  const extractors = presetExtractors(preset);
  return extractors === undefined
    ? htmlToMarkdown(html, { url })
    : htmlToMarkdown(html, { url, extractors });
};

/** Converts fetched HTML to Markdown with webforai, cutting to `maxChars` and marking the cut. */
export const cleanPage: {
  (html: string, options: CleanPageOptions): CleanedPage;
  (options: CleanPageOptions): (html: string) => CleanedPage;
} & typeof cleanPageBody = EffectFunction.dual(2, cleanPageBody);

function cleanPageBody(html: string, options: CleanPageOptions): CleanedPage {
  const preset = options.extract ?? "agent";
  const maxChars = options.maxChars;
  let extraction = preset;
  let markdown = convert(html, options.url, preset);
  if (preset === "agent" && markdown.length > readerCheckChars) {
    const reader = convert(html, options.url, "reader");
    if (chooseExtraction(markdown.length, reader.length) === "reader") {
      extraction = "reader";
      markdown = reader;
    }
  }
  if (maxChars !== undefined && markdown.length > maxChars) {
    return { markdown: markdown.slice(0, maxChars), extraction, truncated: true };
  }
  return { markdown, extraction, truncated: false };
}
