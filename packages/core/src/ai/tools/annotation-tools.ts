import {
  getHighlights,
  getNotes,
  getAllHighlights,
  getAllNotes,
  getBooks,
} from "../../db/database";
import type { ToolDefinition } from "./tool-types";

/** Create get annotations tool for a specific book */
export function createGetAnnotationsTool(bookId: string): ToolDefinition {
  return {
    name: "get_annotations",
    description:
      "Page through the user's highlights and notes in this book. Repeat the same filters with nextOffset to continue.",
    parameters: {
      offset: { type: "number", description: "Use the previous nextOffset, starting at 0" },
      query: { type: "string", description: "Substring of the text, note, title or chapter" },
      type: {
        type: "string",
        description: "'highlights' for highlights only, 'notes' for notes only, 'all' for both",
      },
    },
    execute: async (args) => {
      const type = (args.type as string) || "all";

      if (!["highlights", "notes", "all"].includes(type))
        return { error: "INVALID_ANNOTATION_TYPE" };
      const offset = Number.isSafeInteger(args.offset) ? Math.max(0, Number(args.offset)) : 0;
      const end = offset + 20;
      const query = String(args.query ?? "")
        .trim()
        .toLowerCase();
      const matches = (...fields: (string | undefined)[]) =>
        !query || fields.some((value) => value?.toLowerCase().includes(query));
      let more = false;
      const result: {
        highlights?: Array<{ text: string; note?: string; chapterTitle?: string; color: string }>;
        notes?: Array<{ title: string; content: string; chapterTitle?: string }>;
      } = {};

      if (type === "highlights" || type === "all") {
        const highlights = (await getHighlights(bookId)).filter((h) =>
          matches(h.text, h.note, h.chapterTitle),
        );
        more ||= highlights.length > end;
        result.highlights = highlights.slice(offset, end).map((h) => ({
          text: h.text,
          note: h.note,
          chapterTitle: h.chapterTitle,
          color: h.color,
        }));
      }

      if (type === "notes" || type === "all") {
        const notes = (await getNotes(bookId)).filter((n) =>
          matches(n.title, n.content, n.chapterTitle),
        );
        more ||= notes.length > end;
        result.notes = notes.slice(offset, end).map((n) => ({
          title: n.title,
          content: n.content,
          chapterTitle: n.chapterTitle,
        }));
      }

      return { ...result, nextOffset: more ? end : undefined, complete: !more };
    },
  };
}

/** The application, never a model-supplied book ID, selects the annotation scope. */
export function createLibraryAnnotationsTool(): ToolDefinition {
  return {
    name: "get_annotations",
    description:
      "Page through highlights or notes across the library. Notes include comments on highlights. Continue with nextOffset and the same filters.",
    parameters: {
      type: { type: "string", required: true, description: "'highlights' or 'notes'" },
      days: { type: "number", description: "Only include the most recent N days" },
      bookTitle: { type: "string", description: "Filter by part of a book title" },
      offset: { type: "number", description: "Previous nextOffset or zero" },
      limit: { type: "number", description: "Page size, default 20, maximum 100" },
    },
    execute: async (args) => {
      if (args.type !== "highlights" && args.type !== "notes")
        return { error: "INVALID_ANNOTATION_TYPE" };
      const offset = Number.isSafeInteger(args.offset) ? Math.max(0, Number(args.offset)) : 0;
      const limit = Number.isSafeInteger(args.limit)
        ? Math.min(100, Math.max(1, Number(args.limit)))
        : 20;
      const end = offset + limit;
      const days = args.days as number | undefined;
      const bookTitleSearch = (args.bookTitle as string)?.toLowerCase();
      const books = await getBooks();
      const bookMap = new Map(books.map((b) => [b.id, b.meta.title]));
      const bookIds = bookTitleSearch
        ? books
            .filter((b) => b.meta.title?.toLowerCase().includes(bookTitleSearch))
            .map((b) => b.id)
        : undefined;

      if (args.type === "highlights") {
        const cutoff = days ? Date.now() - days * 86400000 : 0;
        const highlights = (await getAllHighlights(end + 1, { bookIds })).filter(
          (h) => h.createdAt >= cutoff,
        );
        const nextOffset = highlights.length > end ? end : undefined;
        const page = highlights.slice(offset, end);
        return {
          nextOffset,
          showing: page.length,
          total: nextOffset || (!page.length && offset) ? undefined : offset + page.length,
          highlights: page.map(({ text, note, bookId, chapterTitle, color, createdAt }) => ({
            text,
            note,
            bookTitle: bookMap.get(bookId) || "Unknown",
            chapterTitle,
            color,
            createdAt,
          })),
        };
      }
      // Apply both filters before LIMIT. The most recent highlights may have
      // no notes, or may all belong to unrelated books.
      const [notes, highlightNotes] = await Promise.all([
        getAllNotes(end + 1, { bookIds }),
        getAllHighlights(end + 1, { bookIds, withNotes: true }),
      ]);

      let allNotes = [
        ...notes.map((n) => ({
          type: "note" as const,
          title: n.title,
          content: n.content,
          bookId: n.bookId,
          chapterTitle: n.chapterTitle,
          tags: n.tags,
          createdAt: n.createdAt,
        })),
        ...highlightNotes.map((h) => ({
          type: "highlight_note" as const,
          title: h.text.slice(0, 50) + (h.text.length > 50 ? "..." : ""),
          content: h.note || "",
          bookId: h.bookId,
          chapterTitle: h.chapterTitle,
          highlightedText: h.text,
          createdAt: h.createdAt,
        })),
      ];

      if (days) {
        const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
        allNotes = allNotes.filter((n) => n.createdAt >= cutoff);
      }

      if (bookTitleSearch) {
        allNotes = allNotes.filter((n) => {
          const title = bookMap.get(n.bookId)?.toLowerCase() || "";
          return title?.includes(bookTitleSearch);
        });
      }

      allNotes.sort((a, b) => b.createdAt - a.createdAt);
      const nextOffset = allNotes.length > end ? end : undefined;
      allNotes = allNotes.slice(offset, end);

      return {
        nextOffset,
        showing: allNotes.length,
        total: nextOffset || (!allNotes.length && offset) ? undefined : offset + allNotes.length,
        notes: allNotes.map((n) => ({
          type: n.type,
          title: n.title,
          content: n.content,
          bookTitle: bookMap.get(n.bookId) || "Unknown",
          chapterTitle: n.chapterTitle,
          highlightedText: n.type === "highlight_note" ? n.highlightedText : undefined,
          tags: n.type === "note" ? n.tags : undefined,
          createdAt: n.createdAt,
        })),
      };
    },
  };
}
