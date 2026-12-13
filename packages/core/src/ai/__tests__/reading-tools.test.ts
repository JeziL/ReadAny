import { afterEach, describe, expect, it, vi } from "vitest";
import { type BookDocument, registerEpubReader } from "../../book-content";
import { getVectorIndexProvenance } from "../../db/database";
import { search } from "../../rag/search";
import type { Book, ReadingContext } from "../../types";
import { ReadingSources } from "../reading-sources";
import { getAvailableTools } from "../tools";

vi.mock("../../db/database", () => ({ getVectorIndexProvenance: vi.fn() }));
vi.mock("../../rag/search", () => ({ search: vi.fn() }));

const book = { id: "a", format: "epub" } as Book;
const snapshot = {
  bookId: "a",
  currentChapter: { index: 6, href: "six", title: "VI" },
} as ReadingContext;
let unregister: (() => void) | undefined;
afterEach(() => unregister?.());

function fixture(
  context: ReadingContext | null = snapshot,
  signal?: AbortSignal,
  isVectorized = false,
  spoilerFree = false,
) {
  const text = `${"汉字🌕".repeat(380)}最后的反转`;
  const read = vi.fn(async (id: string) => [
    { text: id === "VI" ? text : "neighbor", cfi: "epubcfi(/6/4)" },
  ]);
  const open = vi.fn(
    async (): Promise<BookDocument> => ({
      chapters: [
        { id: "VI", title: "Six", start: 5, end: 6, href: "six" },
        { id: "VII", title: "Seven", start: 7, end: 7, href: "seven" },
      ],
      read,
    }),
  );
  unregister = registerEpubReader(open);
  const sources = new ReadingSources();
  const tools = getAvailableTools({
    book,
    bookId: book.id,
    snapshot: context,
    sources,
    isVectorized,
    spoilerFree,
    enabledSkills: [],
    signal,
  });
  return {
    open,
    read,
    text,
    sources,
    run: (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.name === name)?.execute(args),
  };
}
describe("model-facing reading tools", () => {
  it("matches explicit chapter labels inside the scoped TOC, retaining ambiguous candidates", async () => {
    const { run, open, read } = fixture();
    open.mockResolvedValue({
      chapters: ["第245章 交锋", "第二百四十五章 归途", "Section 245", "第245卷"].map(
        (title, i) => ({ id: String(i), title, start: i, end: i }),
      ),
      read,
    });
    for (const query of ["第二百四十五章", "245章", "第２４５章"]) {
      expect(await run("get_toc", { query })).toMatchObject({
        total: 2,
        items: [{ chapterId: "0" }, { chapterId: "1" }],
      });
    }
    expect(await run("get_toc", { query: "交锋" })).toMatchObject({ total: 1 });
    expect(read).not.toHaveBeenCalled();
  });

  it("reads the current chapter to the end without a TOC call or repeated extraction", async () => {
    const { run, text, read, open } = fixture();
    let cursor: string | undefined;
    let content = "";
    do {
      const page = (await run("read_chapter", {
        chapterId: "current",
        maxTokens: 256,
        cursor,
      })) as { segments: { text: string }[]; coverage: { complete: boolean; nextCursor?: string } };
      expect(page.segments.length).toBeGreaterThan(0);
      content += page.segments.map((s) => s.text).join("");
      cursor = page.coverage.nextCursor;
      expect(page.coverage.complete).toBe(!cursor);
    } while (cursor);
    expect(content).toBe(text);
    expect(open).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledExactlyOnceWith("VI");
  });
  it.each([false, true])(
    "filters the full TOC after browsing page 1 (indexed: %s)",
    async (indexed) => {
      const { run, open, read } = fixture(snapshot, undefined, indexed);
      open.mockResolvedValue({
        chapters: Array.from({ length: 125 }, (_, i) => ({
          id: "id-" + (i + 1),
          title: "第" + (i + 1) + "章",
          start: i,
          end: i,
        })),
        read,
      });
      const first = (await run("get_toc", {})) as { nextPage: number };
      expect(first).toMatchObject({
        page: 1,
        total: 125,
        totalPages: 3,
        nextPage: 2,
        lastItem: { chapterId: "id-125", title: "第125章" },
      });
      expect(first).not.toHaveProperty("nextCursor");
      const next = (await run("get_toc", { page: first.nextPage })) as {
        items: { chapterId: string }[];
        nextPage: number;
      };
      expect(next.items[40].chapterId).toBe("id-101");
      const last = (await run("get_toc", { page: next.nextPage })) as { items: unknown[] };
      expect(last.items).toHaveLength(5);
      expect(last).toMatchObject({ page: 3, nextPage: undefined });
      expect(await run("get_toc", { query: "第一百二十五章", cursor: "60" })).toMatchObject({
        total: 1,
        items: [{ chapterId: "id-125", title: "第125章" }],
      });
      expect(await run("get_toc", { query: "第125章", page: first.nextPage })).toMatchObject({
        page: 1,
        totalPages: 1,
        items: [{ chapterId: "id-125" }],
      });
      expect(read).not.toHaveBeenCalled();
      await run("read_chapter", { chapterId: next.items[40].chapterId });
      expect(read).toHaveBeenCalledExactlyOnceWith("id-101");
    },
  );

  it("paginates only matching headings within the protected directory", async () => {
    const { run, open, read } = fixture(
      {
        ...snapshot,
        currentPosition: { cfi: "point", percentage: 90 },
      },
      undefined,
      true,
      true,
    );
    const allowed = Array.from({ length: 122 }, (_, i) => ({
      id: String(i),
      title: i % 2 ? "Match" : "Other",
      start: i,
      end: i,
    }));
    open.mockResolvedValue({
      chapters: [...allowed, { id: "secret", title: "Match secret", start: 122, end: 122 }],
      chaptersThrough: async () => allowed,
      readThrough: read,
      read,
    });
    const first = await run("get_toc", { query: "Match" });
    expect(first).toMatchObject({ total: 61, nextPage: 2, lastItem: { chapterId: "121" } });
    expect(JSON.stringify(first)).not.toContain("secret");
    expect(await run("get_toc", { query: "Match", page: 2 })).toMatchObject({
      total: 61,
      items: [{ chapterId: "121" }],
    });
    for (const page of [-1, 0, 1.5, 3]) {
      expect(await run("get_toc", { query: "Match", page })).toMatchObject({
        code: "INVALID_PAGE",
        totalPages: 2,
        retryable: true,
      });
    }
    expect(read).not.toHaveBeenCalled();
  });
  it("never reads the active book on a missing or mismatched location", async () => {
    for (const context of [null, { ...snapshot, bookId: "b" }]) {
      const { run, open } = fixture(context);
      await expect(run("read_chapter", { chapterId: "current" })).resolves.toMatchObject({
        code: "NO_CURRENT_LOCATION",
      });
      expect(open).not.toHaveBeenCalled();
    }
  });
  it("keeps the TOC independent of chapter failures and rejects invented cursors", async () => {
    const { run, read } = fixture();
    read.mockRejectedValueOnce(new Error("secret path"));
    await expect(run("read_chapter", { chapterId: "VI" })).resolves.toEqual({
      status: "error",
      code: "CONTENT_UNAVAILABLE",
      error: "CONTENT_UNAVAILABLE",
      retryable: false,
    });
    await expect(run("get_toc", {})).resolves.toMatchObject({ total: 2 });
    await expect(run("read_chapter", { chapterId: "VII", cursor: "wrong" })).resolves.toMatchObject(
      { code: "STALE_CURSOR" },
    );
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("searches without embeddings and allows only returned citation IDs", async () => {
    const { run, sources } = fixture();
    await expect(run("search_book", { query: "反转" })).resolves.toMatchObject({
      results: [{ sourceId: "s1", title: "Six" }],
    });
    expect(sources.resolve("text[[s1]][[s1]][[s9]]")).toMatchObject({
      text: "text[1][1]",
      citations: [{ bookId: "a", chapterTitle: "Six", cfi: "epubcfi(/6/4)" }],
    });
  });
  it("expands a frozen page or a returned source without taking the chapter prefix", async () => {
    const { run, read } = fixture({ ...snapshot, surroundingText: "中间 的段落\n后文" });
    read.mockResolvedValue(
      ["开头", "前文", "中间的段落", "后文", "结尾"].map((text, i) => ({ text, cfi: String(i) })),
    );
    await expect(run("read_passage", { anchor: "current" })).resolves.toMatchObject({
      anchorIndex: 1,
      segments: [{ text: "前文" }, { text: "中间的段落" }, { text: "后文", sourceId: "s3" }],
    });
    await expect(run("read_passage", { anchor: "s3", before: 0 })).resolves.toMatchObject({
      anchorIndex: 0,
      segments: [{ text: "后文" }, { text: "结尾" }],
    });
    await expect(run("read_passage", { anchor: "s99" })).resolves.toMatchObject({
      code: "ANCHOR_UNAVAILABLE",
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("declines to guess which occurrence of a selection to expand", async () => {
    const { run, read } = fixture({
      ...snapshot,
      selection: { text: "重复", chapterTitle: "VI", chapterIndex: 6, cfi: "selection" },
    });
    read.mockResolvedValue([
      { text: "重复", cfi: "a" },
      { text: "重复", cfi: "b" },
    ]);
    await expect(run("read_passage", { anchor: "selection" })).resolves.toMatchObject({
      code: "AMBIGUOUS_ANCHOR",
    });
  });
  it("stops before opening an aborted request", async () => {
    const controller = new AbortController();
    const { run, open } = fixture(snapshot, controller.signal);
    controller.abort();
    await expect(run("get_toc", {})).resolves.toMatchObject({ code: "CANCELLED" });
    expect(open).not.toHaveBeenCalled();
  });
});

describe("whole-book search", () => {
  it.each([false, true])(
    "finds a final section beyond 40 even with an incomplete index (%s)",
    async (indexed) => {
      const { run, open, read } = fixture(snapshot, undefined, indexed);
      vi.mocked(search).mockResolvedValue([
        { chunk: { content: "related", chapterTitle: "Intro", chapterIndex: 0 } },
      ] as Awaited<ReturnType<typeof search>>);
      open.mockResolvedValue({
        chapters: Array.from({ length: 125 }, (_, i) => ({
          id: String(i),
          title: String(i + 1),
          start: i,
          end: i,
        })),
        read,
      });
      read.mockImplementation(async (id) => [
        { text: id === "124" ? "尾声独有的词" : "一些文字", cfi: id },
      ]);
      const page = await run("search_book", { query: "独有的词" });
      expect(page).toMatchObject({
        results: [{ title: "125" }],
        totalMatches: 1,
        coverage: { complete: true, scanned: 125, total: 125 },
      });
      expect(read).toHaveBeenCalledTimes(125);
      if (indexed) expect(page).toMatchObject({ related: [{ title: "Intro" }] });
    },
  );
  it("counts through the end even when the first chapter fills a page", async () => {
    const { run, read } = fixture();
    read.mockImplementation(async (id) =>
      Array.from({ length: id === "VI" ? 5 : 1 }, (_, i) => ({
        text: `example ${id} ${i}`,
        cfi: `${id}-${i}`,
      })),
    );
    const args = { query: "example", exact: true };
    const first = (await run("search_book", args)) as { nextCursor: string };
    expect(first).toMatchObject({
      totalMatches: 6,
      lastMatch: { title: "Seven" },
      coverage: { complete: true },
    });
    expect(first.nextCursor).toBeTruthy();
    await expect(
      run("search_book", { ...args, cursor: first.nextCursor, query: "other" }),
    ).resolves.toMatchObject({ code: "STALE_CURSOR" });
    const second = await run("search_book", { ...args, cursor: first.nextCursor });
    expect(second).toMatchObject({ totalMatches: 6, results: [{ title: "Seven" }] });
    expect(second).not.toHaveProperty("nextCursor", expect.any(String));
    expect(read.mock.calls.map(([id]) => id)).toEqual(["VI", "VII", "VII"]);
  });
  it("reports incomplete coverage instead of a false whole-book zero", async () => {
    const { run, read } = fixture();
    read.mockRejectedValueOnce(new Error("private-path"));
    const page = await run("search_book", { query: "not found", exact: true });
    expect(page).toMatchObject({
      results: [],
      coverage: { complete: false, scanned: 1, total: 2 },
    });
    expect(JSON.stringify(page)).not.toContain("private-path");
  });
  it("keeps a stalled ranking service from masking text results", async () => {
    vi.useFakeTimers();
    try {
      const { run } = fixture(snapshot, undefined, true);
      vi.mocked(search).mockReturnValueOnce(new Promise(() => {}));
      const response = run("search_book", { query: "反转" });
      await vi.advanceTimersByTimeAsync(8000);
      await expect(response).resolves.toMatchObject({
        totalMatches: 1,
        coverage: { complete: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps index fallback distinct from a complete text search", async () => {
    const { run, open } = fixture(snapshot, undefined, true);
    open.mockRejectedValueOnce(new Error("missing"));
    vi.mocked(search).mockResolvedValueOnce([
      { chunk: { content: "related", chapterTitle: "Intro", chapterIndex: 0 } },
    ] as Awaited<ReturnType<typeof search>>);
    await expect(run("search_book", { query: "search" })).resolves.toMatchObject({
      coverage: { scope: "index", complete: false },
      results: [{ title: "Intro" }],
    });
  });
  it("expands a match from a later paragraph and keeps its CFI", async () => {
    const { run, read } = fixture();
    read.mockImplementation(async (id) =>
      id === "VI"
        ? [
            { text: "A", cfi: "A" },
            { text: "B", cfi: "B" },
            { text: "needle", cfi: "C" },
          ]
        : [],
    );
    await run("search_book", { query: "needle", exact: true });
    await expect(run("read_passage", { anchor: "s1" })).resolves.toMatchObject({
      anchorIndex: 1,
      segments: [{ text: "B" }, { text: "needle" }],
    });
  });
  it("stops scanning on cancellation", async () => {
    const controller = new AbortController();
    const { run, read } = fixture(snapshot, controller.signal);
    read.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(run("search_book", { query: "missing" })).resolves.toMatchObject({
      code: "CANCELLED",
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("spoiler-free tool scope", () => {
  const location = {
    ...snapshot,
    currentPosition: { cfi: "point", percentage: 20 },
    surroundingText: "visible",
  };
  it("does not widen a scoped TOC, chapter or source expansion even when given future IDs", async () => {
    const { run, open, read } = fixture(location, undefined, true, true);
    const chapter = { id: "VI", title: "Earlier part", start: 6, end: 7, href: "six" };
    const future = { id: "VII", title: "future secret", start: 7, end: 7 };
    const chaptersThrough = vi.fn(async () => [chapter]);
    const readThrough = vi.fn(async () => [
      { text: "earlier", cfi: "epubcfi(/6/4)" },
      { text: "visible" },
    ]);
    open.mockResolvedValue({ chapters: [chapter, future], read, chaptersThrough, readThrough });
    await expect(run("get_toc", { query: "secret" })).resolves.toMatchObject({
      total: 0,
      items: [],
    });
    await expect(
      run("read_chapter", { chapterId: "VII", spoilerFree: false }),
    ).resolves.toMatchObject({ code: "CHAPTER_NOT_FOUND" });
    const chapterResult = (await run("read_chapter", { chapterId: "current" })) as {
      segments: { sourceId: string }[];
    };
    expect(chapterResult).toMatchObject({
      coverage: { scope: "chapter_prefix", complete: false, nextCursor: undefined },
    });
    const passage = await run("read_passage", {
      anchor: chapterResult.segments[0].sourceId,
      after: 999,
    });
    expect(passage).toMatchObject({ segments: [{ text: "earlier" }, { text: "visible" }] });
    expect(chaptersThrough).toHaveBeenCalledOnce();
    expect(readThrough).toHaveBeenCalledExactlyOnceWith("VI", {
      sectionIndex: 6,
      cfi: "point",
      visibleText: "visible",
    });
    expect(read).not.toHaveBeenCalled();
  });
  it("ignores model-supplied bounds and never runs the whole-book index, even when paging", async () => {
    vi.mocked(search).mockClear();
    const { run, open, read } = fixture(location, undefined, true, true);
    const searchPrefix = vi.fn(async () => ({
      results: [{ text: "earlier", sectionIndex: 0, title: "I" }],
      totalMatches: 2,
      counts: [2],
    }));
    const unrestricted = vi.fn();
    open.mockResolvedValue({ chapters: [], read, search: unrestricted, searchPrefix });
    const args = {
      query: "name",
      scope: "book",
      through: { sectionIndex: 99 },
      spoilerFree: false,
    };
    const page = (await run("search_book", args)) as { nextCursor: string };
    expect(page).toMatchObject({ coverage: { scope: "read_prefix", complete: true } });
    expect(page.nextCursor).toBeTruthy();
    await run("search_book", { ...args, cursor: page.nextCursor });
    expect(searchPrefix).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(searchPrefix as NonNullable<BookDocument["searchPrefix"]>).mock
      .calls) {
      expect(call[1]).toEqual({ sectionIndex: 6, cfi: "point", visibleText: "visible" });
    }
    expect(search).not.toHaveBeenCalled();
    expect(unrestricted).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it("fails closed for a missing location, a different book or an old provider", async () => {
    vi.mocked(search).mockClear();
    for (const context of [null, { ...location, bookId: "other" }]) {
      const { run, open } = fixture(context, undefined, true, true);
      await expect(run("search_book", { query: "name" })).resolves.toMatchObject({
        code: "NO_CURRENT_LOCATION",
      });
      expect(open).not.toHaveBeenCalled();
    }
    const { run, read } = fixture(location, undefined, true, true);
    for (const name of ["get_toc", "read_chapter", "read_passage"])
      await expect(run(name, { chapterId: "current", anchor: "current" })).resolves.toMatchObject({
        code: "PREFIX_READ_UNAVAILABLE",
      });
    await expect(run("search_book", { query: "name" })).resolves.toMatchObject({
      code: "PREFIX_SEARCH_UNAVAILABLE",
    });
    expect(search).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

it.each([undefined, "stale", "current"])(
  "checks the edition before consulting an index (%s)",
  async (fileHash) => {
    vi.mocked(search).mockReset().mockResolvedValue([]);
    vi.mocked(getVectorIndexProvenance).mockResolvedValue({ fileHash } as never);
    unregister = registerEpubReader(async () => ({
      chapters: [{ id: "one", title: "one", start: 0, end: 0 }],
      read: async () => [{ text: "original needle" }],
    }));
    const tool = getAvailableTools({
      book: { ...book, fileHash: "current" },
      isVectorized: true,
      enabledSkills: [],
    }).find((t) => t.name === "search_book");
    const result = await tool?.execute({ query: "needle" });
    expect(result).toMatchObject({
      results: [{ text: "original needle" }],
      coverage: { complete: true },
    });
    expect(search).toHaveBeenCalledTimes(fileHash === "current" ? 1 : 0);
  },
);
