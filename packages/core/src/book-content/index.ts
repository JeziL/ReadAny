import type { Book } from "../types";
import type { ReadBoundary, TextSearchPage, TextSearchRequest } from "./search";

export interface Chapter {
  id: string;
  title: string;
  href?: string;
  path?: string[];
  /** Inclusive spine bounds, independent of the display ordinal. */
  start: number;
  end: number;
  /** Set on a scoped directory when the page ends inside this chapter. */
  clipped?: boolean;
}

export interface Segment {
  text: string;
  cfi?: string;
}

export interface BookDocument {
  chapters: Chapter[];
  // Separate entry point: old providers must never ignore a requested boundary.
  chaptersThrough?(through: ReadBoundary): Promise<Chapter[]>;
  readThrough?(chapterId: string, through: ReadBoundary): Promise<Segment[]>;
  searchPrefix?(
    request: TextSearchRequest,
    through: ReadBoundary,
    signal?: AbortSignal,
  ): Promise<TextSearchPage>;
  search?(request: TextSearchRequest, signal?: AbortSignal): Promise<TextSearchPage>;
  read(chapterId: string): Promise<Segment[]>;
}

type OpenDocument = (book: Book, signal?: AbortSignal) => Promise<BookDocument>;

let openEpub: OpenDocument | undefined;

export function registerEpubReader(open: OpenDocument) {
  openEpub = open;
  return () => {
    if (openEpub === open) openEpub = undefined;
  };
}

export function openEpubDocument(book: Book, signal?: AbortSignal) {
  if (!openEpub) throw new ContentError("PROVIDER_NOT_READY", true);
  return openEpub(book, signal);
}

export class ContentError extends Error {
  constructor(
    public code: string,
    public retryable = false,
  ) {
    super(code);
  }
}

export function resolveCurrentChapter(
  chapters: Chapter[],
  position?: { index: number; href: string },
): Chapter {
  if (!position || position.index < 0) throw new ContentError("NO_CURRENT_LOCATION");
  const candidates = chapters.filter((c) => c.start <= position.index && position.index <= c.end);
  const matches = position.href ? candidates.filter((c) => c.href === position.href) : [];
  if (matches.length) {
    const deepest = Math.max(...matches.map((c) => c.path?.length ?? 0));
    const nodes = matches.filter((c) => (c.path?.length ?? 0) === deepest);
    if (nodes.length === 1) return nodes[0];
  }
  if (candidates.length === 1) return candidates[0];
  throw new ContentError(candidates.length ? "AMBIGUOUS_CHAPTER" : "NO_CURRENT_LOCATION");
}
