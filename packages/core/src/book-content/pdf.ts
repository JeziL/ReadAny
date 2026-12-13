import { type BookDocument, ContentError, type Segment } from "./index";
import { scanText } from "./search";

interface ExtractedGroup {
  index: number;
  content: string;
  segments?: Segment[];
  totalPages?: number;
}

/** Desktop groups pages for vectorization. Expo emits one fake spine CFI per page.
 * Retain physical page numbers even when a scanner skipped unextractable pages. */
export function pdfDocument(groups: ExtractedGroup[], totalPages?: number): BookDocument {
  const pages = new Map<number, Segment>();
  let last = 0;
  for (const group of groups) {
    const segments = group.segments?.length ? group.segments : [{ text: group.content }];
    for (const segment of segments) {
      const number = /^page:([1-9]\d*)$/.exec(segment.cfi ?? "");
      const spine = /^epubcfi\(\/6\/(\d+)\)$/.exec(segment.cfi ?? "");
      const page = number
        ? Number(number[1])
        : spine
          ? Number(spine[1]) / 2
          : segments.length === 1
            ? group.index + 1
            : Number.NaN;
      if (!Number.isSafeInteger(page) || page < 1 || pages.has(page))
        throw new ContentError("AMBIGUOUS_CHAPTER");
      if (!segment.text.trim()) continue;
      last = Math.max(last, page);
      pages.set(page, { text: segment.text, cfi: `page:${page}` });
    }
  }
  if (!pages.size) throw new ContentError("NO_TEXT_LAYER");
  const count = groups[0]?.totalPages ?? totalPages;
  const size = count && Number.isSafeInteger(count) && count >= last ? count : last;
  const chapters = [...pages.keys()]
    .sort((a, b) => a - b)
    .map((page) => ({
      id: `page-${page}`,
      title: `Page ${page}`,
      start: page - 1,
      end: page - 1,
    }));
  return {
    chapters,
    async read(id) {
      const page = /^page-([1-9]\d*)$/.exec(id);
      const segment = page && pages.get(Number(page[1]));
      if (!segment) throw new ContentError("NO_TEXT_LAYER");
      return [segment];
    },
    async search(request, signal) {
      return scanText(
        request,
        size,
        async (index, visit) => {
          const page = index + 1;
          const segment = pages.get(page);
          if (!segment) throw new ContentError("NO_TEXT_LAYER");
          visit(segment.text, () => ({
            chapterId: `page-${page}`,
            title: `Page ${page}`,
            sectionIndex: index,
            cfi: segment.cfi,
          }));
        },
        signal,
      );
    },
  };
}
