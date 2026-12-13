import { beforeEach, describe, expect, it, vi } from "vitest";

// ---- Mocks ----
vi.mock("../../db/database", () => ({
  getBooks: vi.fn(),
  getBook: vi.fn(),
  getIndexedBookSample: vi.fn(),
  getHighlights: vi.fn(),
  getNotes: vi.fn(),
  getAllHighlights: vi.fn(),
  getAllNotes: vi.fn(),
  getSkills: vi.fn(),
  getReadingSessionsByDateRange: vi.fn(),
  updateBook: vi.fn(),
  getGroups: vi.fn(),
  insertGroup: vi.fn(),
  updateGroup: vi.fn(),
  deleteGroup: vi.fn(),
}));

vi.mock("../../rag/search", () => ({
  search: vi.fn(),
}));

vi.mock("../../rag/chunker", () => ({
  estimateTokens: vi.fn((text: string) => Math.ceil(text.length / 4)),
}));

vi.mock("../../events/library-events", () => ({
  emitLibraryChanged: vi.fn(),
}));

vi.mock("../../stores/persist", () => ({
  debouncedSave: vi.fn(),
  loadFromFS: vi.fn(),
}));

vi.mock("../skills/builtin-skills", () => ({
  getBuiltinSkills: vi.fn(() => []),
}));

import {
  deleteGroup,
  getAllHighlights,
  getAllNotes,
  getBook,
  getIndexedBookSample,
  getBooks,
  getGroups,
  getHighlights,
  getNotes,
  getReadingSessionsByDateRange,
  insertGroup,
  updateBook,
  updateGroup,
} from "../../db/database";
import { emitLibraryChanged } from "../../events/library-events";
import { loadFromFS } from "../../stores/persist";
import { createGetAnnotationsTool } from "../tools/annotation-tools";
import { getAvailableTools } from "../tools";
// ---- Helpers ----
function findTool(tools: ReturnType<typeof getAvailableTools>, name: string) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool not found: ${name}`);
  return tool;
}

function makeBook(overrides: Record<string, unknown> = {}) {
  return {
    id: "book-1",
    format: "epub",
    progress: 0.5,
    isVectorized: true,
    tags: [],
    addedAt: Date.now() - 86400000,
    lastOpenedAt: Date.now(),
    meta: {
      title: "Test Book",
      author: "Test Author",
      description: "A test book",
      subjects: ["fiction"],
      language: "en",
    },
    ...overrides,
  };
}

// ============================================
// getAvailableTools — assembly logic
// ============================================
describe("getAvailableTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should return general tools when no bookId", () => {
    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const names = tools.map((t) => t.name);
    expect(names).toContain("search_library");
    expect(names).toContain("get_annotations");
    expect(names).toContain("get_reading_stats");
    expect(names).toContain("getSkills");
    expect(names).toContain("mindmap");
    for (const name of ["tagBooks", "manageBookTags", "updateBookMetadata", "manageBookGroups"]) {
      expect(names).not.toContain(name);
    }
    // Should NOT have book-specific tools
    expect(names).not.toContain("ragSearch");
    expect(names).not.toContain("read_chapter");
  });

  it("never registers retired readers or write aliases, including when a skill reuses an old name", () => {
    const retired = [
      "ragSearch",
      "fallbackSearch",
      "ragToc",
      "fallbackToc",
      "resolveChapterReference",
      "ragContext",
      "fallbackChapterContext",
      "addCitation",
      "getCurrentChapter",
      "getSelection",
      "getRecentHighlights",
      "getReadingProgress",
      "getSurroundingContext",
      "summarize",
      "compareSections",
      "extractEntities",
      "analyzeArguments",
      "findQuotes",
      "getAnnotations",
      "classifyBooks",
      "searchAllHighlights",
      "searchAllNotes",
      "listBooks",
      "getReadingStats",
    ];
    for (const bookId of [null, "a"])
      for (const spoilerFree of [true, false]) {
        const names = getAvailableTools({
          bookId,
          spoilerFree,
          isVectorized: true,
          enabledSkills: retired.map((id) => ({
            id,
            name: id,
            enabled: true,
            prompt: "template",
            parameters: [],
            builtIn: false,
            description: "",
            createdAt: 0,
            updatedAt: 0,
          })),
          confirmChange: async () => true,
        }).map((tool) => tool.name);
        expect(new Set(names).size).toBe(names.length);
        expect(names.filter((name) => retired.includes(name))).toEqual([]);
        expect(names.includes("tagBooks")).toBe(!bookId);
      }
  });

  it("offers scoped search without full chapters or annotations under spoiler protection", () => {
    const tools = getAvailableTools({
      bookId: "a",
      isVectorized: true,
      enabledSkills: [],
      spoilerFree: true,
      confirmChange: async () => true,
    });
    expect(tools.map((tool) => tool.name)).toEqual([
      "get_toc",
      "read_chapter",
      "read_passage",
      "search_book",
      "mindmap",
      "getSkills",
    ]);
  });

  it("does not offer unbounded readers on unsupported protected formats or grant library access for a supplied book", () => {
    const tools = getAvailableTools({
      book: makeBook({ format: "pdf" }) as any,
      spoilerFree: true,
      isVectorized: true,
      enabledSkills: [],
      confirmChange: async () => true,
    });
    expect(tools.map((t) => t.name)).toEqual(["mindmap", "getSkills"]);
  });
  it("binds one read-only tool set to a book independently of the index", () => {
    const names = (isVectorized: boolean) =>
      getAvailableTools({ bookId: "book-1", isVectorized, enabledSkills: [] }).map(
        (tool) => tool.name,
      );
    expect(names(true)).toEqual(names(false));
    expect(names(true)).toContain("read_chapter");
    expect(names(true)).toContain("get_annotations");
    expect(names(true)).not.toContain("updateBookMetadata");
  });

  it("requires explicit confirmation and checks cancellation before mutating a library", async () => {
    const controller = new AbortController();
    const confirmChange = vi.fn(async () => {
      controller.abort();
      return true;
    });
    vi.mocked(getGroups).mockResolvedValue([
      { id: "g1", name: "Fiction", sortOrder: 0, createdAt: 0, updatedAt: 0 },
    ]);
    vi.mocked(getBooks).mockResolvedValue([]);
    const args = { action: "delete", groupId: "g1", reasoning: "not part of the change" };
    for (const confirm of [async () => false, confirmChange]) {
      const tools = getAvailableTools({
        bookId: null,
        isVectorized: false,
        enabledSkills: [],
        confirmChange: confirm,
        signal: controller.signal,
      });
      await expect(findTool(tools, "manageBookGroups").execute(args)).resolves.toHaveProperty(
        "error",
      );
    }
    expect(confirmChange).toHaveBeenCalledWith("manageBookGroups", {
      action: "delete",
      count: 1,
      partialFailurePossible: true,
      changes: [{ id: "g1", before: "Fiction", after: null }],
    });
    expect(deleteGroup).not.toHaveBeenCalled();
  });

  it("keeps group listing available with no confirmation UI without accepting writes", async () => {
    vi.mocked(getBooks).mockResolvedValue([]);
    vi.mocked(getGroups).mockResolvedValue([]);
    const tools = getAvailableTools({ isVectorized: false, enabledSkills: [] });
    expect(
      await findTool(tools, "listBookGroups").execute({ action: "delete", groupId: "g" }),
    ).toMatchObject({ groups: [] });
    expect(deleteGroup).not.toHaveBeenCalled();
  });

  it("lists custom templates without changing native tool schemas or permissions", async () => {
    const skill = {
      id: "custom-skill",
      name: "My Skill",
      description: "Does something",
      prompt: "Do the thing",
      enabled: true,
      builtIn: false,
      parameters: [
        { name: "input", type: "string" as const, description: "Input text", required: true },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [skill] });
    expect(tools.some((tool) => tool.name === skill.id)).toBe(false);
    expect(await findTool(tools, "getSkills").execute({})).toEqual({
      availableSkills: [{ id: skill.id, name: skill.name, description: skill.description }],
    });
    const bookTools = getAvailableTools({
      bookId: "book",
      isVectorized: false,
      spoilerFree: true,
      enabledSkills: [
        skill,
        skill,
        { ...skill, id: "get_annotations" },
        { ...skill, id: "tagBooks" },
        { ...skill, id: "search_book" },
        { ...skill, id: "disabled", enabled: false },
      ],
    });
    expect(bookTools.filter((t) => t.name === skill.id)).toHaveLength(0);
    expect(await findTool(bookTools, "getSkills").execute({ skillId: "disabled" })).toHaveProperty(
      "error",
    );
    expect(bookTools.filter((t) => t.name === "search_book")).toHaveLength(1);
    expect(
      bookTools.some((t) => ["get_annotations", "tagBooks", "disabled"].includes(t.name)),
    ).toBe(false);
  });
});

// ============================================
// search_library tool
// ============================================
describe("search_library tool", () => {
  it("pages untagged metadata without loading every book, and only samples a specified edition", async () => {
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "a", fileHash: "v1" }),
      makeBook({ id: "b", tags: ["fiction"] }),
      makeBook({ id: "deleted", deletedAt: 1 }),
    ] as any);
    const tool = findTool(
      getAvailableTools({ isVectorized: false, enabledSkills: [] }),
      "search_library",
    );
    expect(await tool.execute({ untagged: true })).toMatchObject({
      total: 1,
      books: [{ id: "a" }],
      existingTags: ["fiction"],
    });
    expect(await tool.execute({ includeSample: true })).toHaveProperty("error");
    expect(await tool.execute({ bookId: "deleted", includeSample: true })).toMatchObject({
      total: 0,
    });
    expect(getIndexedBookSample).not.toHaveBeenCalled();
    vi.mocked(getIndexedBookSample).mockResolvedValueOnce(null);
    expect(await tool.execute({ bookId: "a", includeSample: true })).toMatchObject({
      books: [{ sample: null }],
    });
    expect(getIndexedBookSample).toHaveBeenCalledExactlyOnceWith("a", "v1");
  });

  it("does not offer global annotations or index samples under spoiler protection", async () => {
    const tools = getAvailableTools({ isVectorized: false, enabledSkills: [], spoilerFree: true });
    expect(tools.map((t) => t.name)).not.toContain("get_annotations");
    const tool = findTool(tools, "search_library");
    expect(tool.parameters).not.toHaveProperty("includeSample");
    vi.mocked(getBooks).mockResolvedValue([]);
    expect(await tool.execute({ bookId: "a", includeSample: true })).toHaveProperty(
      "error",
      "SCOPE_DENIED",
    );
  });

  beforeEach(() => vi.clearAllMocks());

  it("should return all books", async () => {
    vi.mocked(getBooks).mockResolvedValue([
      makeBook(),
      makeBook({ id: "book-2", meta: { title: "Book 2", author: "Author 2" } }),
    ] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "search_library");
    const result = (await tool.execute({ reasoning: "test" })) as any;

    expect(result.total).toBe(2);
    expect(result.books).toHaveLength(2);
    expect(result.books[0].title).toBe("Test Book");
  });

  it("should filter by search keyword", async () => {
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", meta: { title: "JavaScript Guide", author: "Alice" } }),
      makeBook({ id: "b2", meta: { title: "Python Cookbook", author: "Bob" } }),
    ] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "search_library");
    const result = (await tool.execute({ reasoning: "test", search: "python" })) as any;

    expect(result.total).toBe(1);
    expect(result.books[0].title).toBe("Python Cookbook");
  });

  it("should filter by reading status", async () => {
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", progress: 0 }),
      makeBook({ id: "b2", progress: 0.5 }),
      makeBook({ id: "b3", progress: 1 }),
    ] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "search_library");

    const unread = (await tool.execute({ reasoning: "test", status: "unread" })) as any;
    expect(unread.total).toBe(1);

    const reading = (await tool.execute({ reasoning: "test", status: "reading" })) as any;
    expect(reading.total).toBe(1);

    const completed = (await tool.execute({ reasoning: "test", status: "completed" })) as any;
    expect(completed.total).toBe(1);
  });

  it("should respect limit", async () => {
    const books = Array.from({ length: 30 }, (_, i) =>
      makeBook({ id: `b${i}`, meta: { title: `Book ${i}`, author: "A" } }),
    );
    vi.mocked(getBooks).mockResolvedValue(books as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "search_library");
    const result = (await tool.execute({ reasoning: "test", limit: 5 })) as any;

    expect(result.showing).toBe(5);
    expect(result.total).toBe(30);
    expect(result.nextOffset).toBe(5);
    expect(await tool.execute({ limit: 5, offset: 25 })).toMatchObject({
      showing: 5,
      nextOffset: undefined,
    });
  });
});

// ============================================
// get_annotations tool
// ============================================
describe("get_annotations tool", () => {
  it("filters before paging and exposes entries after the first twenty", async () => {
    vi.mocked(getNotes).mockResolvedValue(
      Array.from({ length: 45 }, (_, i) => ({
        title: "Note",
        content: (i % 2 ? "odd" : "even") + i,
      })) as any,
    );
    const tool = findTool(
      getAvailableTools({ bookId: "a", isVectorized: false, enabledSkills: [] }),
      "get_annotations",
    );
    const args = { type: "notes", query: "odd" };
    expect(await tool.execute(args)).toMatchObject({ nextOffset: 20, complete: false });
    expect(await tool.execute({ ...args, offset: 20 })).toMatchObject({
      complete: true,
      notes: [{ content: "odd41" }, { content: "odd43" }],
    });
  });
  beforeEach(() => vi.clearAllMocks());

  it("should return highlights and notes", async () => {
    vi.mocked(getHighlights).mockResolvedValue([
      { text: "Important text", note: "My note", chapterTitle: "Ch 1", color: "yellow" },
    ] as any);
    vi.mocked(getNotes).mockResolvedValue([
      { title: "Note 1", content: "Note content", chapterTitle: "Ch 1" },
    ] as any);

    const tool = createGetAnnotationsTool("book-1");
    const result = (await tool.execute({ type: "all" })) as any;

    expect(result.highlights).toHaveLength(1);
    expect(result.highlights[0].text).toBe("Important text");
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0].title).toBe("Note 1");
  });

  it("should return only highlights when type is 'highlights'", async () => {
    vi.mocked(getHighlights).mockResolvedValue([
      { text: "Highlight", chapterTitle: "Ch 1", color: "blue" },
    ] as any);

    const tool = createGetAnnotationsTool("book-1");
    const result = (await tool.execute({ type: "highlights" })) as any;

    expect(result.highlights).toHaveLength(1);
    expect(result.notes).toBeUndefined();
  });

  it("should return only notes when type is 'notes'", async () => {
    vi.mocked(getNotes).mockResolvedValue([
      { title: "My Note", content: "Content", chapterTitle: "Ch 1" },
    ] as any);

    const tool = createGetAnnotationsTool("book-1");
    const result = (await tool.execute({ type: "notes" })) as any;

    expect(result.notes).toHaveLength(1);
    expect(result.highlights).toBeUndefined();
  });
});

// ============================================
// library highlights
// ============================================
describe("library highlights", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should return highlights with book titles", async () => {
    vi.mocked(getAllHighlights).mockResolvedValue([
      {
        text: "Important",
        bookId: "b1",
        chapterTitle: "Ch 1",
        color: "yellow",
        createdAt: Date.now(),
      },
    ] as any);
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", meta: { title: "My Book" } }),
    ] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "get_annotations");
    const result = (await tool.execute({ type: "highlights", reasoning: "test" })) as any;

    expect(result.highlights[0].bookTitle).toBe("My Book");
    expect(result.highlights[0].text).toBe("Important");
  });

  it("should filter by days", async () => {
    const now = Date.now();
    vi.mocked(getAllHighlights).mockResolvedValue([
      { text: "Recent", bookId: "b1", createdAt: now - 86400000, color: "yellow" }, // 1 day ago
      { text: "Old", bookId: "b1", createdAt: now - 86400000 * 60, color: "blue" }, // 60 days ago
    ] as any);
    vi.mocked(getBooks).mockResolvedValue([makeBook({ id: "b1" })] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "get_annotations");
    const result = (await tool.execute({ type: "highlights", reasoning: "test", days: 7 })) as any;

    expect(result.total).toBe(1);
    expect(result.highlights[0].text).toBe("Recent");
  });
});

// ============================================
// get_reading_stats tool
// ============================================
describe("get_reading_stats tool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should calculate reading statistics", async () => {
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", progress: 0.5 }),
      makeBook({ id: "b2", progress: 1 }),
      makeBook({ id: "b3", progress: 0 }),
    ] as any);
    vi.mocked(getReadingSessionsByDateRange).mockResolvedValue([
      { totalActiveTime: 600000, pagesRead: 20 }, // 10 min
      { totalActiveTime: 1200000, pagesRead: 40 }, // 20 min
    ] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "get_reading_stats");
    const result = (await tool.execute({ reasoning: "test" })) as any;

    expect(result.library.totalBooks).toBe(3);
    expect(result.library.inProgress).toBe(1);
    expect(result.library.completed).toBe(1);
    expect(result.recentActivity.totalSessions).toBe(2);
    expect(result.recentActivity.totalReadingMinutes).toBe(30);
    expect(result.recentActivity.totalPagesRead).toBe(60);
  });
});

// ============================================
// tagBooks tool
// ============================================
describe("tagBooks tool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should merge tags and update books", async () => {
    vi.mocked(getBook).mockResolvedValue(makeBook({ id: "b1", tags: ["existing"] }) as any);
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "tagBooks");
    const result = (await tool.execute({
      reasoning: "test",
      assignments: JSON.stringify([{ bookId: "b1", tags: ["sci-fi", "existing"] }]),
    })) as any;

    expect(result.taggedCount).toBe(1);
    expect(result.results[0].success).toBe(true);
    // Tags should be deduplicated
    expect(updateBook).toHaveBeenCalledWith("b1", { tags: ["existing", "sci-fi"] });
    expect(emitLibraryChanged).toHaveBeenCalled();
  });

  it("should handle book not found", async () => {
    vi.mocked(getBook).mockResolvedValue(null as any);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "tagBooks");
    const result = (await tool.execute({
      reasoning: "test",
      assignments: JSON.stringify([{ bookId: "nonexistent", tags: ["tag1"] }]),
    })) as any;

    expect(result.taggedCount).toBe(0);
    expect(result.results[0].success).toBe(false);
  });
});

// ============================================
// updateBookMetadata tool
// ============================================
describe("updateBookMetadata tool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should update editable book metadata", async () => {
    vi.mocked(getBook).mockResolvedValue(makeBook({ id: "b1", tags: ["old"] }) as any);
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "updateBookMetadata");
    const result = (await tool.execute({
      reasoning: "test",
      bookId: "b1",
      updates: JSON.stringify({
        title: "New Title",
        author: "New Author",
        publisher: "ReadAny Press",
        tags: ["literature", "classic"],
        rating: 4.5,
      }),
    })) as any;

    expect(result.success).toBe(true);
    expect(result.changedFields).toEqual(["title", "author", "publisher", "rating", "tags"]);
    expect(updateBook).toHaveBeenCalledWith(
      "b1",
      expect.objectContaining({
        tags: ["literature", "classic"],
        meta: expect.objectContaining({
          title: "New Title",
          author: "New Author",
          publisher: "ReadAny Press",
          rating: 4.5,
        }),
      }),
    );
    expect(emitLibraryChanged).toHaveBeenCalled();
  });

  it("should validate group when updating groupId", async () => {
    vi.mocked(getBook).mockResolvedValue(makeBook({ id: "b1" }) as any);
    vi.mocked(getGroups).mockResolvedValue([
      { id: "g1", name: "Fiction", sortOrder: 1, createdAt: 1, updatedAt: 1 },
    ] as any);
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "updateBookMetadata");
    const result = (await tool.execute({
      reasoning: "test",
      bookId: "b1",
      updates: JSON.stringify({ groupId: "g1" }),
    })) as any;

    expect(result.success).toBe(true);
    expect(updateBook).toHaveBeenCalledWith("b1", { groupId: "g1" });
  });

  it("should reject unknown groupId", async () => {
    vi.mocked(getBook).mockResolvedValue(makeBook({ id: "b1" }) as any);
    vi.mocked(getGroups).mockResolvedValue([] as any);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "updateBookMetadata");
    const result = (await tool.execute({
      reasoning: "test",
      bookId: "b1",
      updates: JSON.stringify({ groupId: "missing" }),
    })) as any;

    expect(result.success).toBe(false);
    expect(result.error).toBe("Group not found");
    expect(updateBook).not.toHaveBeenCalled();
  });
});

// ============================================
// manageBookGroups tool
// ============================================
describe("manageBookGroups tool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("list: should return groups with book counts", async () => {
    vi.mocked(getGroups).mockResolvedValue([
      { id: "g1", name: "Fiction", sortOrder: 1, createdAt: 1, updatedAt: 1 },
    ] as any);
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", groupId: "g1" }),
      makeBook({ id: "b2", groupId: undefined }),
    ] as any);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookGroups");
    const result = (await tool.execute({ reasoning: "test", action: "list" })) as any;

    expect(result.success).toBe(true);
    expect(result.groups[0]).toMatchObject({ id: "g1", name: "Fiction", bookCount: 1 });
    expect(result.uncategorizedCount).toBe(1);
  });

  it("create: should create a group", async () => {
    const group = { id: "g1", name: "Fiction", sortOrder: 1, createdAt: 1, updatedAt: 1 };
    vi.mocked(getGroups).mockResolvedValue([] as any);
    vi.mocked(insertGroup).mockResolvedValue(group as any);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookGroups");
    const result = (await tool.execute({
      reasoning: "test",
      action: "create",
      name: "Fiction",
    })) as any;

    expect(result.success).toBe(true);
    expect(insertGroup).toHaveBeenCalledWith({ name: "Fiction" });
    expect(emitLibraryChanged).toHaveBeenCalled();
  });

  it("moveBooks: should move books into a group", async () => {
    vi.mocked(getGroups).mockResolvedValue([
      { id: "g1", name: "Fiction", sortOrder: 1, createdAt: 1, updatedAt: 1 },
    ] as any);
    vi.mocked(getBook).mockResolvedValue(makeBook({ id: "b1" }) as any);
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookGroups");
    const result = (await tool.execute({
      reasoning: "test",
      action: "moveBooks",
      groupId: "g1",
      bookIds: JSON.stringify(["b1"]),
    })) as any;

    expect(result.success).toBe(true);
    expect(result.movedCount).toBe(1);
    expect(updateBook).toHaveBeenCalledWith("b1", { groupId: "g1" });
  });

  it("rename/delete: should update group records", async () => {
    vi.mocked(getGroups).mockResolvedValue([
      { id: "g1", name: "Old", sortOrder: 1, createdAt: 1, updatedAt: 1 },
    ] as any);
    vi.mocked(updateGroup).mockResolvedValue(undefined);
    vi.mocked(deleteGroup).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookGroups");
    const renamed = (await tool.execute({
      reasoning: "test",
      action: "rename",
      groupId: "g1",
      name: "New",
    })) as any;
    const deleted = (await tool.execute({
      reasoning: "test",
      action: "delete",
      groupId: "g1",
    })) as any;

    expect(renamed.success).toBe(true);
    expect(deleted.success).toBe(true);
    expect(updateGroup).toHaveBeenCalledWith("g1", { name: "New" });
    expect(deleteGroup).toHaveBeenCalledWith("g1");
  });
});

// ============================================
// manageBookTags tool
// ============================================
describe("manageBookTags tool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("create: should create new tags", async () => {
    vi.mocked(loadFromFS).mockResolvedValue(["existing-tag"]);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookTags");
    const result = (await tool.execute({
      reasoning: "test",
      action: "create",
      tags: JSON.stringify(["new-tag", "existing-tag"]),
    })) as any;

    expect(result.success).toBe(true);
    expect(result.createdTags).toEqual(["new-tag"]);
  });

  it("rename: should rename tag across all books", async () => {
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", tags: ["old-tag", "keep"] }),
      makeBook({ id: "b2", tags: ["other"] }),
    ] as any);
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookTags");
    const result = (await tool.execute({
      reasoning: "test",
      action: "rename",
      tag: "old-tag",
      newTag: "new-tag",
    })) as any;

    expect(result.success).toBe(true);
    expect(result.affectedBooks).toBe(1);
    expect(updateBook).toHaveBeenCalledWith("b1", { tags: ["new-tag", "keep"] });
  });

  it("delete: should delete tags from all books", async () => {
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", tags: ["tag-to-delete", "keep"] }),
      makeBook({ id: "b2", tags: ["tag-to-delete"] }),
    ] as any);
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookTags");
    const result = (await tool.execute({
      reasoning: "test",
      action: "delete",
      tags: JSON.stringify(["tag-to-delete"]),
    })) as any;

    expect(result.success).toBe(true);
    expect(result.affectedBooks).toBe(2);
    expect(result.deletedTags).toEqual(["tag-to-delete"]);
  });

  it("removeFromBook: should remove tags from specific book", async () => {
    vi.mocked(getBook).mockResolvedValue(
      makeBook({ id: "b1", tags: ["tag1", "tag2", "tag3"] }) as any,
    );
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookTags");
    const result = (await tool.execute({
      reasoning: "test",
      action: "removeFromBook",
      bookId: "b1",
      tags: JSON.stringify(["tag1", "tag3"]),
    })) as any;

    expect(result.success).toBe(true);
    expect(result.remainingTags).toEqual(["tag2"]);
  });

  it("setBookTags: should replace all tags of a book", async () => {
    vi.mocked(getBook).mockResolvedValue(makeBook({ id: "b1", tags: ["old"] }) as any);
    vi.mocked(updateBook).mockResolvedValue(undefined);

    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookTags");
    const result = (await tool.execute({
      reasoning: "test",
      action: "setBookTags",
      bookId: "b1",
      tags: JSON.stringify(["new1", "new2"]),
    })) as any;

    expect(result.success).toBe(true);
    expect(result.tags).toEqual(["new1", "new2"]);
  });

  it("should return error for unknown action", async () => {
    const tools = getAvailableTools({
      confirmChange: async () => true,
      bookId: null,
      isVectorized: false,
      enabledSkills: [],
    });
    const tool = findTool(tools, "manageBookTags");
    const result = (await tool.execute({ reasoning: "test", action: "invalid" })) as any;

    expect(result.success).toBe(false);
    expect(result.error).toContain("Unknown action");
  });
});

// ============================================
// mindmap tool — including mermaid conversion
// ============================================
describe("mindmap tool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should return mindmap with markdown format", async () => {
    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "mindmap");

    const markdown = "# Main\n## Branch 1\n### Sub 1\n- Item A\n## Branch 2";
    const result = (await tool.execute({ reasoning: "test", title: "Test Map", markdown })) as any;

    expect(result.type).toBe("mindmap");
    expect(result.title).toBe("Test Map");
    expect(result.markdown).toBe(markdown);
    expect(result.stats.nodeCount).toBe(5);
  });

  it("should convert mermaid syntax to markmap markdown", async () => {
    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "mindmap");

    const mermaidInput = "mindmap\n  Root\n    Branch 1\n      Leaf A\n    Branch 2";
    const result = (await tool.execute({
      reasoning: "test",
      title: "Test",
      markdown: mermaidInput,
    })) as any;

    expect(result.type).toBe("mindmap");
    // Should have been converted — no longer starts with "mindmap"
    expect(result.markdown).not.toContain("mindmap");
    expect(result.markdown).toContain("#");
  });

  it("should convert ```mermaid code fence format", async () => {
    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "mindmap");

    const mermaidFenced = "```mermaid\nmindmap\n  Root\n    A\n    B\n```";
    const result = (await tool.execute({
      reasoning: "test",
      title: "Test",
      markdown: mermaidFenced,
    })) as any;

    expect(result.markdown).not.toContain("```mermaid");
    expect(result.markdown).toContain("#");
  });
});

// ============================================
// getSkills tool
// ============================================
describe("getSkills tool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should return matching skills", async () => {
    const { getBuiltinSkills } = await import("../skills/builtin-skills");
    vi.mocked(getBuiltinSkills).mockReturnValue([
      {
        id: "mindmap",
        name: "思维导图",
        description: "Generate mindmap",
        prompt: "...",
        parameters: [],
        enabled: true,
        builtIn: true,
      },
      {
        id: "summary",
        name: "摘要",
        description: "Generate summary",
        prompt: "...",
        parameters: [],
        enabled: true,
        builtIn: true,
      },
    ] as any);

    const tools = getAvailableTools({
      bookId: null,
      isVectorized: false,
      enabledSkills: getBuiltinSkills(),
    });
    const tool = findTool(tools, "getSkills");
    const result = (await tool.execute({ reasoning: "test", task: "思维导图" })) as any;

    expect(result.found).toBeGreaterThan(0);
    expect(result.skills[0].id).toBe("mindmap");
  });

  it("should return all available skills when no match", async () => {
    const { getBuiltinSkills } = await import("../skills/builtin-skills");
    vi.mocked(getBuiltinSkills).mockReturnValue([
      {
        id: "skill1",
        name: "Skill 1",
        description: "Desc",
        prompt: "...",
        parameters: [],
        enabled: true,
        builtIn: true,
      },
    ] as any);

    const tools = getAvailableTools({
      bookId: null,
      isVectorized: false,
      enabledSkills: getBuiltinSkills(),
    });
    const tool = findTool(tools, "getSkills");
    const result = (await tool.execute({ reasoning: "test", task: "nonexistent" })) as any;

    expect(result.found).toBe(0);
    expect(result.availableSkills).toBeDefined();
  });
});

// ============================================
// library notes
// ============================================
describe("library notes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("continues a merged page without reporting the page size as a library total", async () => {
    vi.mocked(getBooks).mockResolvedValue([]);
    vi.mocked(getAllNotes).mockResolvedValue([
      { title: "new", createdAt: 3 },
      { title: "old", createdAt: 1 },
    ] as any);
    vi.mocked(getAllHighlights).mockResolvedValue([
      { text: "mid", note: "note", createdAt: 2 },
    ] as any);
    const tool = findTool(
      getAvailableTools({ isVectorized: false, enabledSkills: [] }),
      "get_annotations",
    );
    expect(await tool.execute({ type: "notes", limit: 2 })).toMatchObject({
      nextOffset: 2,
      total: undefined,
      notes: [{ title: "new" }, { title: "mid" }],
    });
    expect(await tool.execute({ type: "notes", limit: 2, offset: 2 })).toMatchObject({
      total: 3,
      notes: [{ title: "old" }],
    });
  });

  it("should combine notes and highlight notes", async () => {
    vi.mocked(getAllNotes).mockResolvedValue([
      {
        title: "Note 1",
        content: "Content 1",
        bookId: "b1",
        chapterTitle: "Ch 1",
        tags: ["tag1"],
        createdAt: Date.now(),
      },
    ] as any);
    vi.mocked(getAllHighlights).mockResolvedValue([
      {
        text: "Highlighted text with a note",
        note: "My annotation",
        bookId: "b1",
        chapterTitle: "Ch 1",
        createdAt: Date.now(),
      },
    ] as any);
    vi.mocked(getBooks).mockResolvedValue([makeBook({ id: "b1" })] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "get_annotations");
    const result = (await tool.execute({ type: "notes", reasoning: "test" })) as any;

    expect(result.total).toBe(2);
    const types = result.notes.map((n: any) => n.type);
    expect(types).toContain("note");
    expect(types).toContain("highlight_note");
  });

  it("should filter by book title", async () => {
    vi.mocked(getAllNotes).mockResolvedValue([
      { title: "Note", content: "C", bookId: "b1", createdAt: Date.now() },
      { title: "Note", content: "C", bookId: "b2", createdAt: Date.now() },
    ] as any);
    vi.mocked(getAllHighlights).mockResolvedValue([] as any);
    vi.mocked(getBooks).mockResolvedValue([
      makeBook({ id: "b1", meta: { title: "JavaScript Guide" } }),
      makeBook({ id: "b2", meta: { title: "Python Cookbook" } }),
    ] as any);

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [] });
    const tool = findTool(tools, "get_annotations");
    const result = (await tool.execute({
      type: "notes",
      reasoning: "test",
      bookTitle: "Python",
    })) as any;

    expect(result.total).toBe(1);
    expect(result.notes[0].bookTitle).toBe("Python Cookbook");
    expect(getAllNotes).toHaveBeenCalledWith(21, { bookIds: ["b2"] });
    expect(getAllHighlights).toHaveBeenCalledWith(21, { bookIds: ["b2"], withNotes: true });
  });
});

// ============================================
// Load a template by ID
// ============================================
describe("custom skill lookup", () => {
  it("loads only the chosen template and its parameter definitions", async () => {
    const skill = {
      id: "my-skill",
      name: "My Custom Skill",
      description: "Does awesome things",
      prompt: "Follow these steps...",
      enabled: true,
      builtIn: false,
      parameters: [
        { name: "topic", type: "string" as const, description: "The topic", required: true },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const tools = getAvailableTools({ bookId: null, isVectorized: false, enabledSkills: [skill] });
    const tool = findTool(tools, "getSkills");
    expect(await tool.execute({ skillId: "my-skill" })).toMatchObject({
      skillId: skill.id,
      prompt: skill.prompt,
      parameters: skill.parameters,
    });
    expect(await tool.execute({ skillId: "my" })).toMatchObject({ code: "SKILL_UNAVAILABLE" });
  });
});

describe("library change proposals", () => {
  beforeEach(() => vi.clearAllMocks());
  const args = { bookId: "b1", action: "setBookTags", tags: '["new"]' };
  const tags = (confirmChange: () => Promise<boolean>) =>
    findTool(
      getAvailableTools({ isVectorized: false, enabledSkills: [], confirmChange }),
      "manageBookTags",
    );

  it("previews the exact change and rejects a stale confirmation", async () => {
    vi.mocked(getBook)
      .mockResolvedValueOnce(makeBook({ id: "b1", tags: ["old"] }) as any)
      .mockResolvedValueOnce(makeBook({ id: "b1", tags: ["changed"] }) as any);
    const confirm = vi.fn(async () => true);
    expect(await tags(confirm).execute(args)).toMatchObject({ error: "CHANGE_STALE" });
    expect(confirm).toHaveBeenCalledWith(
      "manageBookTags",
      expect.objectContaining({
        count: 1,
        changes: [
          expect.objectContaining({
            id: "b1",
            before: { tags: ["old"] },
            after: { tags: ["new"] },
          }),
        ],
      }),
    );
    expect(updateBook).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "deduplicates simultaneous and replayed proposals after approval %s",
    async (allowed) => {
      vi.mocked(getBook).mockResolvedValue(makeBook({ id: "b1" }) as any);
      const confirm = vi.fn(async () => allowed);
      const tool = tags(confirm);
      await Promise.all([tool.execute(args), tool.execute({ ...args, reasoning: "duplicate" })]);
      await tool.execute(args);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(updateBook).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );

  it("validates the whole batch before confirmation", async () => {
    const confirm = vi.fn(async () => true);
    const result = await tags(confirm).execute({ ...args, tags: '["valid",42]' });
    expect(result).toHaveProperty("error");
    expect(confirm).not.toHaveBeenCalled();
    expect(updateBook).not.toHaveBeenCalled();
  });
});

it("expires an approval without committing a delayed change", async () => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  try {
    vi.mocked(getBook).mockResolvedValue(makeBook({ id: "one" }) as any);
    const tools = getAvailableTools({
      isVectorized: false,
      enabledSkills: [],
      confirmChange: async () => {
        vi.advanceTimersByTime(121000);
        return true;
      },
    });
    const tool = findTool(tools, "manageBookTags");
    expect(
      await tool.execute({ bookId: "one", action: "setBookTags", tags: '["x"]' }),
    ).toMatchObject({ error: "CHANGE_EXPIRED" });
    expect(updateBook).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
