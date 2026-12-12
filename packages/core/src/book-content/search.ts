import { type BookDocument, ContentError, type Segment } from "./index";

/** Supplied only by the frozen reader context, never by tool arguments. */
export interface ReadBoundary {
  sectionIndex: number;
  cfi: string;
  visibleText: string;
}

export interface TextSearchRequest {
  query: string;
  exact: boolean;
  offset: number;
  // Held by the caller, never accepted from the model. -1 denotes an unreadable section.
  counts?: number[];
}
export interface TextHit extends Segment {
  sectionIndex: number;
  position?: "before_page" | "overlaps_page";
  chapterId?: string;
  title: string;
}
export interface TextSearchPage {
  results: TextHit[];
  lastMatch?: TextHit;
  counts: number[];
  totalMatches: number;
}

type Visit = (text: string, locate: () => Omit<TextHit, "text">) => void;
const PAGE_SIZE = 5;

/** Page the excerpts, not the scope. Keep only counts and a bounded number of excerpts.
 * On continuation only reopen sections containing requested results. */
export async function scanText(
  request: TextSearchRequest,
  size: number,
  visitSection: (index: number, visit: Visit) => Promise<void>,
  signal?: AbortSignal,
): Promise<TextSearchPage> {
  const { query, exact, offset, counts: previous } = request;
  if (!size) throw new ContentError("NO_TEXT_LAYER");
  if (previous && previous.length !== size) throw new ContentError("STALE_CURSOR");
  const terms = exact ? [query.toLowerCase()] : query.toLowerCase().split(/\s+/);
  const results: TextHit[] = [];
  const counts: number[] = [];
  let totalMatches = 0;
  let sawText = false;
  let lastMatch: TextHit | undefined;
  for (let index = 0; index < size; index++) {
    if (signal?.aborted) throw new ContentError("CANCELLED");
    if (
      previous &&
      (previous[index] <= 0 ||
        totalMatches + previous[index] <= offset ||
        results.length === PAGE_SIZE)
    ) {
      counts.push(previous[index]);
      totalMatches += Math.max(0, previous[index]);
      continue;
    }
    let count = 0;
    const page: TextHit[] = [];
    let last: (() => TextHit) | undefined;
    try {
      await visitSection(index, (text, locate) => {
        if (!text.trim()) return;
        sawText = true;
        const lower = text.toLowerCase();
        const at = terms.map((term) => lower.indexOf(term)).find((n) => n >= 0);
        if (at === undefined) return;
        const ordinal = totalMatches + count++;
        if (ordinal < offset) return;
        const hit = () => ({ ...locate(), text: text.slice(Math.max(0, at - 220), at + 400) });
        if (ordinal < offset + PAGE_SIZE) page.push(hit());
        else if (!previous) last = hit;
      });
      if (signal?.aborted) throw new ContentError("CANCELLED");
      if (last) lastMatch = last();
    } catch (error) {
      if (signal?.aborted || (error instanceof ContentError && error.code === "CANCELLED"))
        throw new ContentError("CANCELLED");
      if (previous) throw new ContentError("STALE_CURSOR");
      counts.push(-1);
      continue;
    }
    if (previous && count !== previous[index]) throw new ContentError("STALE_CURSOR");
    counts.push(count);
    results.push(...page);
    totalMatches += count;
  }
  if (counts.every((n) => n < 0)) throw new ContentError("CONTENT_UNAVAILABLE");
  if (!sawText && !previous) throw new ContentError("NO_TEXT_LAYER");
  return { results, lastMatch, counts, totalMatches };
}

export function searchDocument(
  doc: BookDocument,
  request: TextSearchRequest,
  signal?: AbortSignal,
) {
  if (doc.search) return doc.search(request, signal);
  return scanText(
    request,
    doc.chapters.length,
    async (index, visit) => {
      const chapter = doc.chapters[index];
      for (const { text, cfi } of await doc.read(chapter.id)) {
        visit(text, () => ({
          chapterId: chapter.id,
          title: chapter.title,
          sectionIndex: chapter.start,
          cfi,
        }));
      }
    },
    signal,
  );
}
