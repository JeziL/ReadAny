import { ContentError, type Segment } from "./index";

/** A selection or page can span inline elements and paragraph breaks. Do not
 * silently use the first occurrence of a repeated phrase or the chapter start. */
export function locatePassage(segments: Segment[], anchor: Segment): number {
  if (anchor.cfi) {
    const exact = segments.findIndex((s) => s.cfi === anchor.cfi);
    if (exact >= 0) return exact;
  }
  const normalize = (text: string) => text.replace(/\s+/gu, "");
  const needle = normalize(anchor.text);
  if (!needle) throw new ContentError("ANCHOR_UNAVAILABLE");
  const paragraphs = segments.map((s) => normalize(s.text));
  const content = paragraphs.join("");
  const at = content.indexOf(needle);
  if (at < 0) throw new ContentError("ANCHOR_UNAVAILABLE");
  if (content.indexOf(needle, at + 1) >= 0) throw new ContentError("AMBIGUOUS_ANCHOR");
  let end = 0;
  return paragraphs.findIndex((text) => {
    end += text.length;
    return end > at;
  });
}
