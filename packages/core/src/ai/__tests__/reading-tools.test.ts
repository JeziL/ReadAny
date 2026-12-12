import { afterEach, describe, expect, it, vi } from "vitest";
import { type BookDocument, registerEpubReader } from "../../book-content";
import type { Book, ReadingContext } from "../../types";
import { ReadingSources } from "../reading-sources";
import { getAvailableTools } from "../tools";

const book = { id: "a", format: "epub" } as Book;
const snapshot = {
  bookId: "a",
  currentChapter: { index: 6, href: "six", title: "VI" },
} as ReadingContext;
let unregister: (() => void) | undefined;
afterEach(() => unregister?.());

function fixture(context: ReadingContext | null = snapshot, signal?: AbortSignal) {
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
    isVectorized: false,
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
  it("pages past 100 titles, scopes the cursor to its query and opens only the requested chapter", async () => {
    const { run, read, open } = fixture();
    open.mockResolvedValue({
      chapters: Array.from({ length: 125 }, (_, i) => ({
        id: String(i + 1),
        title: `Part ${i + 1}`,
        start: i,
        end: i,
      })),
      read,
    });
    const first = (await run("get_toc", {})) as { nextCursor: string };
    expect(first.nextCursor).toBeTruthy();
    await expect(
      run("get_toc", { query: "Other", cursor: first.nextCursor }),
    ).resolves.toMatchObject({ code: "STALE_CURSOR" });
    const next = (await run("get_toc", { cursor: first.nextCursor })) as {
      items: { chapterId: string }[];
    };
    expect(next.items[40].chapterId).toBe("101");
    expect(read).not.toHaveBeenCalled();
    await run("read_chapter", { chapterId: next.items[40].chapterId });
    expect(read).toHaveBeenCalledExactlyOnceWith("101");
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
