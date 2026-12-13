import {
  type BookDocument,
  type Chapter,
  ContentError,
  type Segment,
  openEpubDocument,
  resolveCurrentChapter,
} from "../../book-content";
import { pdfDocument } from "../../book-content/pdf";
import { locatePassage } from "../../book-content/passage";
import { type TextHit, searchDocument } from "../../book-content/search";
import { getBook, getVectorIndexProvenance } from "../../db/database";
import { search } from "../../rag/search";
import type { Book, ReadingContext } from "../../types";
import { fallbackContentService } from "../fallback-content-service";
import type { ReadingSources } from "../reading-sources";
import { normalizeHeading } from "./heading";
import type { ToolDefinition } from "./tool-types";

interface Options {
  bookId: string;
  book?: Book | null;
  snapshot?: ReadingContext | null;
  spoilerFree?: boolean;
  isVectorized: boolean;
  sources: ReadingSources;
  signal?: AbortSignal;
}

// An optional remote embedding call must not consume the entire tool timeout
// and hide successful local full-text results.
async function rankedPassages(bookId: string, query: string, fileHash?: string) {
  // Legacy indexes without a version cannot establish facts for a versioned copy.
  if (fileHash) {
    const index = await getVectorIndexProvenance(bookId).catch(() => null);
    if (index?.fileHash !== fileHash) return [];
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      search({ bookId, query, mode: "hybrid", topK: 5, threshold: 0.3 }).catch(() => []),
      new Promise<never[]>((resolve) => {
        timeout = setTimeout(() => resolve([]), 8_000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function openDocument(options: Options): Promise<BookDocument> {
  const book = options.book ?? (await getBook(options.bookId));
  if (!book || book.deletedAt || book.id !== options.bookId)
    throw new ContentError("BOOK_UNAVAILABLE");
  if (book.format === "epub") return openEpubDocument(book, options.signal);
  if (options.spoilerFree) throw new ContentError("PREFIX_SEARCH_UNAVAILABLE");
  // Compatibility adapter for formats without a lazy spine reader yet.
  const chapters = await fallbackContentService.getChapters(book);
  if (book.format === "pdf") return pdfDocument(chapters, book.meta.totalPages);
  if (!chapters.length) throw new ContentError("NO_TEXT_LAYER");
  return {
    chapters: chapters.map((c, i) => ({
      id: `ch_${i + 1}`,
      title: c.title,
      start: c.index,
      end: c.index,
    })),
    async read(id) {
      const chapter = chapters.find((_c, i) => id === `ch_${i + 1}`);
      if (!chapter) throw new ContentError("CHAPTER_NOT_FOUND");
      return chapter.segments?.length ? chapter.segments : [{ text: chapter.content }];
    },
  };
}

const TOC_PAGE_SIZE = 60;

function tocItem({ id, title, path }: Chapter) {
  return { chapterId: id, title, path: path?.length ? path : undefined };
}

interface Cursor {
  key: string;
  index: number;
  offset: number;
}

// Use a conservative CJK estimate, and never split a surrogate pair.
function takePrefix(text: string, budget: number) {
  let length = 0;
  let remaining = budget;
  for (const character of text) {
    const cost = character.charCodeAt(0) < 128 ? 0.25 : 1;
    if (remaining < cost) break;
    remaining -= cost;
    length += character.length;
  }
  return { length, remaining };
}

export function createReadingTools(options: Options): ToolDefinition[] {
  const { bookId, signal, sources, spoilerFree } = options;
  const snapshot = options.snapshot?.bookId === bookId ? options.snapshot : null;
  const through =
    spoilerFree && snapshot && snapshot.currentChapter.index >= 0 && snapshot.currentPosition?.cfi
      ? {
          sectionIndex: snapshot.currentChapter.index,
          cfi: snapshot.currentPosition.cfi,
          visibleText: snapshot.surroundingText,
        }
      : undefined;
  let document: Promise<BookDocument> | undefined;
  function open() {
    document ??= openDocument(options).catch((error) => {
      document = undefined;
      throw error;
    });
    return document;
  }
  // Search can still recover earlier sections if the current page cannot
  // be verified. Other reads require a separate, verified document view.
  let scoped: Promise<BookDocument> | undefined;
  async function openForReading() {
    if (!spoilerFree) return open();
    if (!through) throw new ContentError("NO_CURRENT_LOCATION");
    const doc = await open();
    const { chaptersThrough, readThrough } = doc;
    if (!chaptersThrough || !readThrough) throw new ContentError("PREFIX_READ_UNAVAILABLE");
    scoped ??= chaptersThrough(through)
      .then((chapters) => ({
        chapters,
        async read(id: string) {
          if (!chapters.some((chapter) => chapter.id === id))
            throw new ContentError("CHAPTER_NOT_FOUND");
          return readThrough(id, through);
        },
      }))
      .catch((error) => {
        scoped = undefined;
        throw error;
      });
    return scoped;
  }
  const reads = new Map<string, Promise<Segment[]>>();
  async function read(doc: BookDocument, key: string) {
    checkSignal();
    let reading = reads.get(key);
    if (!reading) {
      reading = doc.read(key).catch((error) => {
        if (reads.get(key) === reading) reads.delete(key);
        throw error;
      });
      reads.set(key, reading);
      if (reads.size > 3) {
        const oldest = reads.keys().next();
        if (!oldest.done) reads.delete(oldest.value);
      }
    }
    const raw = await reading;
    checkSignal();
    if (!raw.length) throw new ContentError("NO_TEXT_LAYER");
    return raw;
  }
  const locations = new Map<string, { chapter: Chapter; index?: number; excerpt?: Segment }>();
  const searchCounts = new Map<string, number[]>();
  function searchHit(hit: TextHit, doc: BookDocument) {
    const { chapterId, title, sectionIndex, text, cfi } = hit;
    const sourceId = sources.add(bookId, title, sectionIndex, text, cfi);
    const chapter = doc.chapters.find((c) => c.id === chapterId);
    if (sourceId && chapter) locations.set(sourceId, { chapter, excerpt: { text, cfi } });
    return { chapterId, title, text, sourceId, position: hit.position };
  }
  function addSource(chapter: Chapter, index: number, text: string, cfi?: string) {
    const sourceId = sources.add(bookId, chapter.title, chapter.start, text, cfi);
    if (sourceId) locations.set(sourceId, { chapter, index });
    return sourceId;
  }
  const cursors = new Map<string, Cursor>();
  function resume(key: string, cursor: unknown) {
    if (cursor === undefined) return { index: 0, offset: 0 };
    const value = cursors.get(String(cursor));
    if (!value || value.key !== key) throw new ContentError("STALE_CURSOR");
    return value;
  }
  function save(key: string, index: number, offset = 0) {
    const id = `cur_${Math.random().toString(36).slice(2)}`;
    cursors.set(id, { key, index, offset });
    return id;
  }
  function checkSignal() {
    if (signal?.aborted) throw new ContentError("CANCELLED");
  }
  const cursor = {
    type: "string" as const,
    description: "Opaque nextCursor from the preceding page of this request.",
  };
  const tools: ToolDefinition[] = [
    {
      name: "get_toc",
      description:
        (spoilerFree
          ? "List headings and IDs only through the visible page."
          : "List chapter titles and IDs in reading order.") +
        " For a known chapter, query its label directly across all allowed headings. lastItem previews the last match when more pages exist.",
      parameters: {
        query: {
          type: "string",
          description:
            "Title substring or chapter label, e.g. 第十二章 or 第12章. Omit page when changing this filter.",
        },
        page: {
          type: "number",
          description:
            "1-based page of matching headings. Default 1. For more, repeat the same query with nextPage.",
        },
      },
      async execute(args) {
        // The TOC is already materialized and scoped. Random access needs no
        // opaque continuation state, even if the model changes its filter.
        const doc = await openForReading();
        const query = normalizeHeading(String(args.query ?? ""));
        const chapters = query
          ? doc.chapters.filter((c) => normalizeHeading(c.title).includes(query))
          : doc.chapters;
        const total = chapters.length;
        const totalPages = Math.ceil(total / TOC_PAGE_SIZE);
        const requestedPage = args.page ?? 1;
        // A model can carry the previous nextPage into a narrower filter.
        // If the full filtered result fits, return it and report the actual page.
        const page =
          query &&
          totalPages <= 1 &&
          Number.isSafeInteger(requestedPage) &&
          Number(requestedPage) > 1
            ? 1
            : requestedPage;
        if (
          typeof page !== "number" ||
          !Number.isSafeInteger(page) ||
          page < 1 ||
          page > Math.max(1, totalPages)
        ) {
          return {
            status: "error",
            code: "INVALID_PAGE",
            message: "Page outside the filtered directory. Omit page to start a new query.",
            retryable: true,
            totalPages,
          };
        }
        const start = (page - 1) * TOC_PAGE_SIZE;
        const more = page < totalPages;
        return {
          status: "ok",
          page,
          totalPages,
          total,
          nextPage: more ? page + 1 : undefined,
          lastItem: more ? tocItem(chapters[total - 1]) : undefined,
          items: chapters.slice(start, start + TOC_PAGE_SIZE).map(tocItem),
        };
      },
    },
    {
      name: "read_chapter",
      description: spoilerFree
        ? "Read an earlier chapter or 'current' through the visible page. chapter_prefix covers only the part read. Continue with coverage.nextCursor when present."
        : "Read original chapter text. 'current' means the chapter at send time. A partial result includes nextCursor for continuing the same chapter.",
      parameters: {
        chapterId: {
          type: "string",
          description: "'current' or a chapterId from the table of contents",
          required: true,
        },
        cursor,
        maxTokens: { type: "number", description: "Approximate page size, 256 to 6000 tokens." },
      },
      async execute(args) {
        if (args.chapterId === "current" && (!snapshot || snapshot.currentChapter.index < 0))
          throw new ContentError("NO_CURRENT_LOCATION");
        const doc = await openForReading();
        if (
          args.chapterId === "current" &&
          options.book?.format === "pdf" &&
          !doc.chapters.some((c) => c.start === snapshot?.currentChapter.index)
        )
          throw new ContentError("NO_TEXT_LAYER");
        const chapter =
          args.chapterId === "current"
            ? resolveCurrentChapter(doc.chapters, snapshot?.currentChapter)
            : doc.chapters.find((c) => c.id === args.chapterId);
        if (!chapter) throw new ContentError("CHAPTER_NOT_FOUND");
        const key = chapter.id;
        let { index, offset } = resume(key, args.cursor);
        const raw = await read(doc, key);
        let remaining = Math.min(6000, Math.max(256, Math.floor(Number(args.maxTokens) || 4000)));
        const segments = [];
        while (index < raw.length && remaining > 24) {
          const segment = raw[index];
          const rest = segment.text.slice(offset);
          const { length: count, remaining: unused } = takePrefix(rest, remaining - 20);
          const text = rest.slice(0, count);
          if (text)
            segments.push({
              text,
              sourceId: addSource(chapter, index, text, segment.cfi),
            });
          if (count < rest.length) {
            offset += count;
            break;
          }
          remaining = unused;
          index++;
          offset = 0;
        }
        const complete = index === raw.length;
        const limited = through && (chapter.clipped ?? chapter.end >= through.sectionIndex);
        return {
          status: "ok",
          chapterId: key,
          title: chapter.title,
          segments,
          coverage: {
            scope: limited ? "chapter_prefix" : "chapter",
            complete: complete && !limited,
            nextCursor: complete ? undefined : save(key, index, offset),
          },
        };
      },
    },
    {
      name: "read_passage",
      description: spoilerFree
        ? "Read paragraphs around the current page, selection or a sourceId in this turn, within the same chapter and never past the visible page."
        : "Read paragraphs around the visible excerpt, selection or a source from this turn. Limited to the same chapter. Some indexed hits have no original paragraph mapping.",
      parameters: {
        anchor: {
          type: "string",
          description: "'current', 'selection', or a sourceId",
          required: true,
        },
        before: { type: "number", description: "Preceding paragraphs, 0 to 3" },
        after: { type: "number", description: "Following paragraphs, 0 to 3" },
      },
      async execute(args) {
        const anchor = String(args.anchor);
        const location = locations.get(anchor);
        const excerpt =
          location?.excerpt ??
          (anchor === "selection"
            ? snapshot?.selection
            : anchor === "current" && snapshot
              ? { text: snapshot.surroundingText, cfi: snapshot.currentPosition?.cfi }
              : null);
        if (!location && !excerpt?.text) throw new ContentError("ANCHOR_UNAVAILABLE");
        const doc = await openForReading();
        const chapter =
          location?.chapter ?? resolveCurrentChapter(doc.chapters, snapshot?.currentChapter);
        const raw = await read(doc, chapter.id);
        const index =
          location?.index ?? locatePassage(raw, { text: excerpt?.text ?? "", cfi: excerpt?.cfi });
        const count = (value: unknown) =>
          typeof value === "number" ? Math.min(3, Math.max(0, Math.floor(value))) : 1;
        const start = Math.max(0, index - count(args.before));
        if (takePrefix(raw[index].text, 600).length < raw[index].text.length)
          throw new ContentError("PARAGRAPH_TOO_LONG");
        const segments = raw.slice(start, index + count(args.after) + 1).map(({ text, cfi }, i) => {
          const length = takePrefix(text, 600).length;
          const part = text.slice(0, length);
          return {
            text: part,
            truncated: length < text.length,
            sourceId: addSource(chapter, start + i, part, cfi),
          };
        });
        return {
          status: "ok",
          chapterId: chapter.id,
          title: chapter.title,
          anchorIndex: index - start,
          segments,
          coverage: { scope: "passage", complete: false },
        };
      },
    },
    {
      name: "search_book",
      description: spoilerFree
        ? "Search earlier chapters and the current chapter up to the visible page at send time. Find previous mentions of names, words or phrases. Later text is excluded. before_page marks earlier paragraphs, overlaps_page includes the visible page. Results are in reading order. totalMatches counts matching paragraphs in this range."
        : "Search the whole book. totalMatches counts matching paragraphs, not occurrences. Results are paged in reading order. lastMatch previews the end of the matches. related is a separate ranked index sample. Only coverage.complete proves all text sections were scanned. Set exact for a literal phrase without related results.",
      parameters: {
        query: { type: "string", description: "Text or topic to find", required: true },
        exact: { type: "boolean", description: "Literal phrase in reading order" },
        cursor,
      },
      async execute(args) {
        if (spoilerFree && !through) throw new ContentError("NO_CURRENT_LOCATION");
        const query = String(args.query ?? "").trim();
        if (!query) throw new ContentError("EMPTY_QUERY");
        const exact = args.exact === true;
        const key = JSON.stringify(["search", query, exact]);
        const { index: offset } = resume(key, args.cursor);
        const counts = offset ? searchCounts.get(key) : undefined;
        const ranked =
          !spoilerFree && options.isVectorized && !exact && !offset
            ? rankedPassages(bookId, query, options.book?.fileHash)
            : Promise.resolve([]);
        const scan = async () => {
          const doc = await open();
          checkSignal();
          const request = { query, exact, offset, counts };
          if (spoilerFree) {
            if (!through || !doc.searchPrefix) throw new ContentError("PREFIX_SEARCH_UNAVAILABLE");
            return { doc, page: await doc.searchPrefix(request, through, signal) };
          }
          return { doc, page: await searchDocument(doc, request, signal) };
        };
        const [raw, hits] = await Promise.all([scan().catch((error) => ({ error })), ranked]);
        checkSignal();
        const related = hits
          .filter(({ chunk }) => !chunk.bookId || chunk.bookId === bookId)
          .map(({ chunk }) => ({
            title: chunk.chapterTitle,
            text: chunk.content.slice(0, 900),
            sourceId: sources.add(
              bookId,
              chunk.chapterTitle,
              chunk.chapterIndex,
              chunk.content,
              chunk.startCfi,
            ),
          }));
        if ("error" in raw) {
          if (!related.length) throw raw.error;
          return {
            status: "ok",
            order: "relevance",
            results: related,
            coverage: { scope: "index", complete: false },
          };
        }
        const { doc, page } = raw;
        searchCounts.set(key, page.counts);
        const skipped = page.counts.flatMap((n, i) => (n < 0 ? [i] : []));
        const end = offset + page.results.length;
        return {
          status: "ok",
          order: "document",
          coverage: {
            scope: spoilerFree ? "read_prefix" : "book",
            complete: !skipped.length,
            scanned: page.counts.length - skipped.length,
            total: page.counts.length,
          },
          skippedSections: skipped,
          totalMatches: page.totalMatches,
          results: page.results.map((hit) => searchHit(hit, doc)),
          lastMatch: page.lastMatch && searchHit(page.lastMatch, doc),
          related: related.length ? related : undefined,
          nextCursor: end < page.totalMatches ? save(key, end) : undefined,
        };
      },
    },
  ];
  if (spoilerFree && options.book && options.book.format !== "epub") return [];
  return tools.map((tool) => ({
    ...tool,
    async execute(args) {
      try {
        checkSignal();
        if (
          options.book &&
          (options.book.id !== bookId ||
            options.book.deletedAt ||
            (snapshot?.fileHash && snapshot.fileHash !== options.book.fileHash))
        )
          throw new ContentError("BOOK_UNAVAILABLE");
        const result = await tool.execute(args);
        checkSignal();
        return result;
      } catch (error) {
        const failure =
          error instanceof ContentError ? error : new ContentError("CONTENT_UNAVAILABLE");
        return {
          status: "error",
          code: failure.code,
          error: failure.code,
          retryable: failure.retryable,
        };
      }
    },
  }));
}
