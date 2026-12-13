import { getBooks, getIndexedBookSample, getReadingSessionsByDateRange } from "../../db/database";
import { z } from "zod";
import type { LibraryPlan } from "./library-plan";

import type { Book, BookMeta, BookReview } from "../../types";
import { splitEditableList } from "../../utils/book-metadata";
import { generateId } from "../../utils/generate-id";
import type { ToolDefinition } from "./tool-types";

const BOOK_METADATA_FIELDS = [
  "title",
  "author",
  "publisher",
  "language",
  "isbn",
  "description",
  "coverUrl",
  "publishDate",
  "rating",
  "subjects",
  "tags",
  "reviews",
  "groupId",
] as const;

type BookMetadataField = (typeof BOOK_METADATA_FIELDS)[number];

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value.trim()) return {};
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parseStringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return Array.from(new Set(value.map((item) => String(item).trim()).filter(Boolean)));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) throw new Error("Expected a JSON array");
      return Array.from(new Set(parsed.map((item) => String(item).trim()).filter(Boolean)));
    }
    return splitEditableList(trimmed);
  }
  throw new Error("Expected a string list or JSON array");
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  return text || undefined;
}

function normalizeMetadataReviews(
  value: unknown,
  originalReviews: BookReview[],
): BookReview[] | undefined {
  if (value === undefined) return undefined;
  const now = Date.now();
  const originalById = new Map(originalReviews.map((review) => [review.id, review]));

  if (Array.isArray(value)) {
    const reviews = value
      .map((item) => {
        if (typeof item === "string") {
          const content = item.trim();
          if (!content) return null;
          return { id: generateId(), content, createdAt: now, updatedAt: now };
        }
        if (!item || typeof item !== "object") return null;
        const raw = item as Partial<BookReview>;
        const content = String(raw.content ?? "").trim();
        if (!content) return null;
        const original = raw.id ? originalById.get(raw.id) : undefined;
        return {
          id: raw.id || generateId(),
          content,
          createdAt: raw.createdAt || original?.createdAt || now,
          updatedAt: original && original.content.trim() === content ? original.updatedAt : now,
        };
      })
      .filter((review): review is BookReview => Boolean(review));
    return reviews;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as unknown;
    return normalizeMetadataReviews(parsed, originalReviews);
  }

  throw new Error("Expected reviews to be a JSON array");
}

function buildMetadataToolUpdate(
  book: Book,
  rawUpdates: Record<string, unknown>,
): { updates: Partial<Book>; changedFields: BookMetadataField[]; ignoredFields: string[] } {
  const nextMeta: BookMeta = { ...book.meta };
  const update: Partial<Book> = {};
  const changedFields: BookMetadataField[] = [];
  const ignoredFields = Object.keys(rawUpdates).filter(
    (field) => !BOOK_METADATA_FIELDS.includes(field as BookMetadataField),
  );

  const setMetaString = (
    field: keyof Pick<
      BookMeta,
      "publisher" | "language" | "isbn" | "description" | "coverUrl" | "publishDate"
    >,
  ) => {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, field)) return;
    nextMeta[field] = normalizeOptionalString(rawUpdates[field]);
    changedFields.push(field as BookMetadataField);
  };

  if (Object.prototype.hasOwnProperty.call(rawUpdates, "title")) {
    const title = normalizeOptionalString(rawUpdates.title);
    if (title) {
      nextMeta.title = title;
      changedFields.push("title");
    }
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "author")) {
    nextMeta.author = String(rawUpdates.author ?? "").trim();
    changedFields.push("author");
  }

  setMetaString("publisher");
  setMetaString("language");
  setMetaString("isbn");
  setMetaString("description");
  setMetaString("coverUrl");
  setMetaString("publishDate");

  if (Object.prototype.hasOwnProperty.call(rawUpdates, "rating")) {
    const rawRating = rawUpdates.rating;
    if (rawRating === null || rawRating === "" || rawRating === undefined) {
      nextMeta.rating = undefined;
    } else {
      const rating = Math.max(0, Math.min(5, Number(rawRating)));
      nextMeta.rating = Number.isFinite(rating) ? rating : undefined;
    }
    changedFields.push("rating");
  }

  if (Object.prototype.hasOwnProperty.call(rawUpdates, "subjects")) {
    const subjects = parseStringList(rawUpdates.subjects) ?? [];
    nextMeta.subjects = subjects.length > 0 ? subjects : undefined;
    changedFields.push("subjects");
  }

  if (Object.prototype.hasOwnProperty.call(rawUpdates, "reviews")) {
    const reviews = normalizeMetadataReviews(rawUpdates.reviews, book.meta.reviews || []);
    nextMeta.reviews = reviews && reviews.length > 0 ? reviews : undefined;
    changedFields.push("reviews");
  }

  if (Object.prototype.hasOwnProperty.call(rawUpdates, "tags")) {
    update.tags = parseStringList(rawUpdates.tags) ?? [];
    changedFields.push("tags");
  }

  if (Object.prototype.hasOwnProperty.call(rawUpdates, "groupId")) {
    update.groupId = normalizeOptionalString(rawUpdates.groupId);
    changedFields.push("groupId");
  }

  if (changedFields.some((field) => field !== "tags" && field !== "groupId")) {
    update.meta = nextMeta;
  }

  return { updates: update, changedFields, ignoredFields };
}

const offsetParameter = {
  type: "number" as const,
  description: "Use the previous nextOffset with the same filters to continue (default 0).",
};

function pageBounds(args: Record<string, unknown>) {
  const limit = Number.isSafeInteger(args.limit)
    ? Math.min(100, Math.max(1, Number(args.limit)))
    : 20;
  const offset = Number.isSafeInteger(args.offset) ? Math.max(0, Number(args.offset)) : 0;
  return { offset, end: offset + limit };
}

/** List all books in the user's library */
export function createSearchLibraryTool(allowSample: boolean): ToolDefinition {
  return {
    name: "search_library",
    description:
      "Search library metadata, tags and progress. Page with nextOffset. To categorize books, filter by untagged and infer suitable tags from the evidence.",
    parameters: {
      bookId: { type: "string", description: "Filter by an exact ID from the library" },
      untagged: { type: "boolean", description: "Only return books with no tags" },
      ...(allowSample
        ? {
            includeSample: {
              type: "boolean" as const,
              description:
                "With one exact bookId only. Request a short, incomplete sample from a verified index if available.",
            },
          }
        : {}),
      search: {
        type: "string",
        description: "Search keyword to filter by title or author",
      },
      status: {
        type: "string",
        description:
          "Filter by reading status: 'unread' (0%), 'reading' (1-99%), or 'completed' (100%)",
      },
      offset: offsetParameter,
      limit: {
        type: "number",
        description: "Maximum number of books to return (default 20, maximum 100)",
      },
    },
    execute: async (args) => {
      const { offset, end } = pageBounds(args);
      const searchTerm = (args.search as string)?.toLowerCase();
      const status = args.status as string | undefined;
      let books = (await getBooks()).filter((b) => !b.deletedAt);
      const existingTags =
        args.untagged || args.bookId ? [...new Set(books.flatMap((book) => book.tags))] : undefined;
      if (args.includeSample && (!allowSample || !args.bookId)) return { error: "SCOPE_DENIED" };
      if (args.bookId) books = books.filter((book) => book.id === args.bookId);
      if (args.untagged === true) books = books.filter((book) => !book.tags.length);

      // Filter by search keyword
      if (searchTerm) {
        books = books.filter(
          (b) =>
            b.meta.title?.toLowerCase().includes(searchTerm) ||
            b.meta.author?.toLowerCase().includes(searchTerm),
        );
      }

      // Filter by reading status
      if (status === "unread") {
        books = books.filter((b) => !b.progress || b.progress === 0);
      } else if (status === "reading") {
        books = books.filter((b) => b.progress > 0 && b.progress < 1);
      } else if (status === "completed") {
        books = books.filter((b) => b.progress >= 1);
      }

      const page = books.slice(offset, end);
      const target = page[0];
      const sample =
        args.includeSample === true && target?.fileHash
          ? await getIndexedBookSample(target.id, target.fileHash).catch(() => null)
          : undefined;
      const result = page.map((b) => ({
        tags: b.tags,
        groupId: b.groupId,
        ...(args.bookId || args.untagged
          ? {
              subjects: b.meta.subjects,
              language: b.meta.language,
              description: b.meta.description?.slice(0, 800),
            }
          : {}),
        ...(args.includeSample ? { sample: sample ?? null } : {}),
        id: b.id,
        title: b.meta.title,
        author: b.meta.author,
        format: b.format,
        progress: `${Math.round((b.progress || 0) * 100)}%`,
        isVectorized: b.isVectorized,
        addedAt: b.addedAt,
        lastOpenedAt: b.lastOpenedAt,
      }));
      return {
        existingTags,
        total: books.length,
        showing: result.length,
        nextOffset: books.length > end ? end : undefined,
        books: result,
      };
    },
  };
}

/** Get reading statistics across all books */
export function createReadingStatsTool(): ToolDefinition {
  return {
    name: "get_reading_stats",
    description:
      "Get the user's reading statistics, including total books, reading time, and recent activity. Use this when the user asks about their reading habits, statistics, or activity summary.",
    parameters: {
      reasoning: {
        type: "string",
        description: "Brief explanation of why you are calling this tool",
      },
      days: {
        type: "number",
        description: "Number of recent days to include for activity stats (default: 30)",
      },
    },
    execute: async (args) => {
      const days = (args.days as number) || 30;
      const books = await getBooks();
      const endDate = new Date();
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);
      const sessions = await getReadingSessionsByDateRange(startDate, endDate);

      const totalReadingTimeMs = sessions.reduce((sum, s) => sum + s.totalActiveTime, 0);
      const totalPagesRead = sessions.reduce((sum, s) => sum + s.pagesRead, 0);
      const booksInProgress = books.filter((b) => b.progress > 0 && b.progress < 1);
      const booksCompleted = books.filter((b) => b.progress >= 1);

      return {
        library: {
          totalBooks: books.length,
          inProgress: booksInProgress.length,
          completed: booksCompleted.length,
        },
        recentActivity: {
          periodDays: days,
          totalSessions: sessions.length,
          totalReadingMinutes: Math.round(totalReadingTimeMs / 60000),
          totalPagesRead,
        },
        recentBooks: books.slice(0, 5).map((b) => ({
          title: b.meta.title,
          author: b.meta.author,
          progress: Math.round((b.progress || 0) * 100),
        })),
      };
    },
  };
}

const tagList = z.array(z.string().trim().min(1));

/** Batch-apply tags to books */
export function createTagBooksTool(plan: LibraryPlan): ToolDefinition {
  return {
    name: "tagBooks",
    description:
      "Propose tags for one or more books by ID. Prefer existing tags when they fit the content. Changes require user confirmation.",
    parameters: {
      reasoning: {
        type: "string",
        description: "Brief explanation of why you are calling this tool",
      },
      assignments: {
        type: "string",
        description:
          'JSON array of {bookId, tags: string[]}. Example: [{"bookId":"abc","tags":["科幻","小说"]}]',
        required: true,
      },
    },
    execute: async (args) => {
      const assignments = z
        .array(
          z.object({
            bookId: z.string().min(1),
            tags: tagList,
          }),
        )
        .min(1)
        .parse(JSON.parse(String(args.assignments)));
      if (new Set(assignments.map((item) => item.bookId)).size !== assignments.length)
        return { error: "DUPLICATE_BOOK" };
      const results: {
        bookId: string;
        title?: string;
        tags?: string[];
        success: boolean;
        error?: string;
      }[] = [];
      for (const { bookId, tags } of assignments) {
        const book = await plan.book(bookId);
        if (!book) {
          results.push({ bookId, success: false, error: "Book not found" });
          continue;
        }
        const merged = [...new Set([...book.tags, ...tags])];
        plan.changeBook(book, { tags: merged });
        results.push({
          bookId,
          title: book.meta.title,
          tags: merged,
          success: true,
        });
      }
      const result = {
        results,
        taggedCount: results.filter((r) => r.success).length,
      };
      return result;
    },
  };
}

/** Update book metadata and placement fields */
export function createUpdateBookMetadataTool(plan: LibraryPlan): ToolDefinition {
  return {
    name: "updateBookMetadata",
    description:
      "Propose editable book metadata changes by book ID. Pass updates as a JSON object. Changes require user confirmation.",
    parameters: {
      reasoning: {
        type: "string",
        description: "Brief explanation of why you are updating this book metadata",
      },
      bookId: {
        type: "string",
        description: "Book ID to update",
        required: true,
      },
      updates: {
        type: "string",
        description:
          'JSON object with any editable fields. Example: {"title":"New title","author":"Author","tags":["文学"],"rating":4.5,"groupId":"group-id","reviews":["Short review"]}',
        required: true,
      },
    },
    execute: async (args) => {
      const bookId = String(args.bookId || "").trim();
      if (!bookId) return { success: false, error: "bookId is required" };

      const book = await plan.book(bookId);
      if (!book) return { success: false, error: "Book not found" };

      let rawUpdates: Record<string, unknown>;
      try {
        rawUpdates = parseJsonObject(args.updates);
      } catch (error) {
        return { success: false, error: `Invalid updates JSON: ${(error as Error).message}` };
      }

      let built: ReturnType<typeof buildMetadataToolUpdate>;
      try {
        built = buildMetadataToolUpdate(book, rawUpdates);
      } catch (error) {
        return { success: false, error: `Invalid metadata update: ${(error as Error).message}` };
      }

      if (built.changedFields.length === 0) {
        return {
          success: false,
          error: "No supported metadata fields were provided",
          ignoredFields: built.ignoredFields,
        };
      }

      if (Object.prototype.hasOwnProperty.call(built.updates, "groupId") && built.updates.groupId) {
        const groups = await plan.groups();
        if (!groups.some((group) => group.id === built.updates.groupId)) {
          return { success: false, error: "Group not found" };
        }
      }

      plan.changeBook(book, built.updates);
      return {
        success: true,
        bookId,
        title: built.updates.meta?.title ?? book.meta.title,
        changedFields: built.changedFields,
        ignoredFields: built.ignoredFields,
      };
    },
  };
}

/** Manage book groups and move books between groups */
export function createManageBookGroupsTool(plan: LibraryPlan): ToolDefinition {
  return {
    name: "manageBookGroups",
    description:
      "Manage library groups: list groups, create a group, rename a group, delete a group, or move one/multiple books into a group. Use this when the user asks AI to organize books into groups or adjust the group list.",
    parameters: {
      reasoning: {
        type: "string",
        description: "Brief explanation of why you are managing groups",
      },
      action: {
        type: "string",
        description: '"list" | "create" | "rename" | "delete" | "moveBooks"',
        required: true,
      },
      groupId: {
        type: "string",
        description:
          "Group ID for rename/delete/moveBooks. Use empty string to move books to uncategorized.",
      },
      name: {
        type: "string",
        description: "Group name for create/rename",
      },
      bookIds: {
        type: "string",
        description: 'JSON array of book IDs to move. Example: ["book-1","book-2"]',
      },
    },
    execute: async (args) => {
      const action = String(args.action || "").trim();

      if (action === "list") {
        const groups = await plan.groups();
        const books = await plan.books();
        return {
          success: true,
          groups: groups.map((group) => ({
            id: group.id,
            name: group.name,
            bookCount: books.filter((book) => book.groupId === group.id).length,
          })),
          uncategorizedCount: books.filter((book) => !book.groupId).length,
        };
      }

      if (action === "create") {
        const name = String(args.name || "").trim();
        if (!name) return { success: false, error: "name is required for create" };
        const existing = (await plan.groups()).find((group) => group.name === name);
        if (existing)
          return { success: true, action, group: existing, message: "Group already exists" };
        plan.createGroup(name);
        return { success: true, action };
      }

      if (action === "rename") {
        const groupId = String(args.groupId || "").trim();
        const name = String(args.name || "").trim();
        if (!groupId || !name)
          return { success: false, error: "groupId and name are required for rename" };
        const group = (await plan.groups()).find((item) => item.id === groupId);
        if (!group) return { success: false, error: "Group not found" };
        plan.renameGroup(group, name);
        return { success: true, action, groupId, name };
      }

      if (action === "delete") {
        const groupId = String(args.groupId || "").trim();
        if (!groupId) return { success: false, error: "groupId is required for delete" };
        const group = (await plan.groups()).find((item) => item.id === groupId);
        if (!group) return { success: false, error: "Group not found" };
        await plan.removeGroup(group);
        return { success: true, action, groupId, name: group.name };
      }

      if (action === "moveBooks") {
        const groupId = String(args.groupId || "").trim() || undefined;
        let bookIds: string[];
        try {
          bookIds = parseStringList(args.bookIds) ?? [];
        } catch (error) {
          return { success: false, error: `Invalid bookIds: ${(error as Error).message}` };
        }
        if (bookIds.length === 0)
          return { success: false, error: "bookIds is required for moveBooks" };
        if (groupId && !(await plan.groups()).some((group) => group.id === groupId)) {
          return { success: false, error: "Group not found" };
        }

        const results = [];
        for (const bookId of bookIds) {
          const book = await plan.book(bookId);
          if (!book) {
            results.push({ bookId, success: false, error: "Book not found" });
            continue;
          }
          plan.changeBook(book, { groupId });
          results.push({ bookId, title: book.meta.title, success: true });
        }
        return {
          success: true,
          action,
          groupId,
          movedCount: results.filter((result) => result.success).length,
          results,
        };
      }

      return { success: false, error: `Unknown action: ${action}` };
    },
  };
}

/** Manage book tags: create, rename, delete, remove from book, set book tags */
export function createManageBookTagsTool(plan: LibraryPlan): ToolDefinition {
  return {
    name: "manageBookTags",
    description:
      "Manage book tags: create new tags (without assigning to books), rename a tag across all books, delete one or more tags from all books, remove specific tags from a book, or replace all tags of a book. Use when the user asks to create, modify, rename, or delete tags. For delete action, you can delete multiple tags at once by passing a JSON array.",
    parameters: {
      reasoning: {
        type: "string",
        description: "Brief explanation of why you are calling this tool",
      },
      action: {
        type: "string",
        description: '"create" | "rename" | "delete" | "removeFromBook" | "setBookTags"',
        required: true,
      },
      tag: {
        type: "string",
        description:
          "The tag to rename (for rename action). For delete action, use 'tags' parameter instead to support batch deletion.",
      },
      newTag: {
        type: "string",
        description: "New tag name (for rename action)",
      },
      bookId: {
        type: "string",
        description: "Book ID (for removeFromBook/setBookTags)",
      },
      tags: {
        type: "string",
        description:
          'JSON array of tags. For create action: tags to create. For delete action: tags to delete. For removeFromBook/setBookTags: tags to remove/set. Example: ["科幻","小说"]',
      },
    },
    execute: async (args) => {
      const action = args.action as string;

      if (action === "create") {
        let tagsToCreate: string[] = [];
        if (args.tags) {
          tagsToCreate = tagList.parse(JSON.parse(String(args.tags)));
        } else if (args.tag) {
          tagsToCreate = [args.tag as string];
        }
        if (tagsToCreate.length === 0) {
          return { success: false, error: "tag or tags is required for create" };
        }
        // Load existing tags
        const existingTags = await plan.tags();
        const existingSet = new Set(existingTags);
        const newTags: string[] = [];
        for (const tag of tagsToCreate) {
          if (!existingSet.has(tag)) {
            newTags.push(tag);
            existingSet.add(tag);
          }
        }
        if (newTags.length === 0) {
          return {
            success: true,
            action: "create",
            createdTags: [],
            message: "All tags already exist",
          };
        }
        const allTags = [...existingSet].sort();
        plan.saveTags(existingTags, allTags);
        return { success: true, action: "create", createdTags: newTags, totalTags: allTags.length };
      }

      if (action === "rename") {
        const oldTag = args.tag as string;
        const newTag = args.newTag as string;
        if (!oldTag || !newTag) {
          return { success: false, error: "Both tag and newTag are required for rename" };
        }
        const books = await plan.books();
        let affectedCount = 0;
        for (const book of books) {
          if (book.tags?.includes(oldTag)) {
            const updated = book.tags.map((t) => (t === oldTag ? newTag : t));
            const deduped = [...new Set(updated)];
            plan.changeBook(book, { tags: deduped });
            affectedCount++;
          }
        }
        return { success: true, action: "rename", oldTag, newTag, affectedBooks: affectedCount };
      }

      if (action === "delete") {
        // Support both single tag (via 'tag' param) and multiple tags (via 'tags' param)
        let tagsToDelete: string[] = [];
        if (args.tags) {
          tagsToDelete = tagList.parse(JSON.parse(String(args.tags)));
        } else if (args.tag) {
          tagsToDelete = [args.tag as string];
        }
        if (tagsToDelete.length === 0) {
          return { success: false, error: "tag or tags is required for delete" };
        }
        const books = await plan.books();
        let affectedCount = 0;
        for (const book of books) {
          const hasAnyTag = tagsToDelete.some((tag) => book.tags?.includes(tag));
          if (hasAnyTag) {
            const updated = book.tags?.filter((t) => !tagsToDelete.includes(t)) || [];
            plan.changeBook(book, { tags: updated });
            affectedCount++;
          }
        }
        plan.deleteTags(tagsToDelete);
        return {
          success: true,
          action: "delete",
          deletedTags: tagsToDelete,
          affectedBooks: affectedCount,
        };
      }

      if (action === "removeFromBook") {
        const bookId = args.bookId as string;
        const tagsToRemove: string[] = tagList.parse(JSON.parse(String(args.tags)));
        if (!bookId || !tagsToRemove) {
          return { success: false, error: "bookId and tags are required for removeFromBook" };
        }
        const book = await plan.book(bookId);
        if (!book) {
          return { success: false, error: "Book not found" };
        }
        const updated = book.tags?.filter((t) => !tagsToRemove.includes(t)) || [];
        plan.changeBook(book, { tags: updated });
        return {
          success: true,
          action: "removeFromBook",
          bookId,
          title: book.meta.title,
          removedTags: tagsToRemove,
          remainingTags: updated,
        };
      }

      if (action === "setBookTags") {
        const bookId = args.bookId as string;
        const newTags: string[] = tagList.parse(JSON.parse(String(args.tags)));
        if (!bookId || !newTags) {
          return { success: false, error: "bookId and tags are required for setBookTags" };
        }
        const book = await plan.book(bookId);
        if (!book) {
          return { success: false, error: "Book not found" };
        }
        const deduped = [...new Set(newTags)];
        plan.changeBook(book, { tags: deduped });
        return {
          success: true,
          action: "setBookTags",
          bookId,
          title: book.meta.title,
          tags: deduped,
        };
      }

      return { success: false, error: `Unknown action: ${action}` };
    },
  };
}
