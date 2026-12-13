import { constants } from "node:fs";
import { access, mkdir as fsMkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHighlights } from "../db/database";
import { type IPlatformService, setPlatformService } from "../services";
import { getReadingContextSnapshot, readingContextService } from "./reading-context-service";

vi.mock("../db/database", () => ({
  getHighlights: vi.fn(),
}));

const mockedGetHighlights = vi.mocked(getHighlights);

type TestPlatform = IPlatformService & {
  deletedFiles: string[];
};

function createPlatform(root: string): TestPlatform {
  const deletedFiles: string[] = [];
  return {
    deletedFiles,
    platformType: "desktop",
    isDesktop: true,
    isMobile: false,
    async readFile(path) {
      return readFile(path);
    },
    async writeFile(path, data) {
      await writeFile(path, data);
    },
    async writeTextFile(path, content) {
      await writeFile(path, content, "utf8");
    },
    async readTextFile(path) {
      return readFile(path, "utf8");
    },
    async mkdir(path) {
      await fsMkdir(path, { recursive: true });
    },
    async exists(path) {
      try {
        await access(path, constants.F_OK);
        return true;
      } catch {
        return false;
      }
    },
    async deleteFile(path) {
      deletedFiles.push(path);
      await rm(path, { force: true });
    },
    async getAppDataDir() {
      return root;
    },
    async getDataDir() {
      return root;
    },
    async joinPath(...parts) {
      return join(...parts);
    },
    convertFileSrc(path) {
      return path;
    },
    async pickFile() {
      return null;
    },
    async loadDatabase() {
      throw new Error("not used");
    },
    async fetch() {
      throw new Error("not used");
    },
    async createWebSocket() {
      throw new Error("not used");
    },
    async getAppVersion() {
      return "0.0.0-test";
    },
    async kvGetItem() {
      return null;
    },
    async kvSetItem() {},
    async kvRemoveItem() {},
    async kvGetAllKeys() {
      return [];
    },
    async copyToClipboard() {
      throw new Error("not used");
    },
    async shareOrDownloadFile() {
      throw new Error("not used");
    },
  };
}

describe("readingContextService", () => {
  let root: string;
  let platform: TestPlatform;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "readany-context-"));
    platform = createPlatform(root);
    setPlatformService(platform);
    mockedGetHighlights.mockResolvedValue([
      { text: "Recent note", cfi: "epubcfi(/6/2)", note: "sticky" },
      { text: "Older note", cfi: "epubcfi(/6/4)", note: null },
    ] as any);
    readingContextService.clearContext();
    await readingContextService.flushSnapshot();
  });

  afterEach(async () => {
    readingContextService.clearContext();
    await readingContextService.flushSnapshot();
    await rm(root, { force: true, recursive: true });
    setPlatformService(null as unknown as IPlatformService);
  });

  it("captures location before highlights finish and isolates later turns and other books", async () => {
    let finish!: () => void;
    mockedGetHighlights.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([]);
        }),
    );
    const pending = readingContextService.updateContext({
      bookId: "a",
      currentChapter: { title: "VI", index: 6, href: "six" },
      currentPosition: { cfi: "old", percentage: 50 },
    });
    readingContextService.updateSelection(
      { text: "chosen", chapterIndex: 6, chapterTitle: "VI", cfi: "quote" },
      "a",
    );
    const sent = getReadingContextSnapshot("a");
    await readingContextService.updateContext({
      bookId: "a",
      currentChapter: { title: "VII", index: 7, href: "seven" },
      currentPosition: { cfi: "new", percentage: 60 },
    });
    await readingContextService.updateContext({ bookId: "b" });
    finish();
    await pending;
    expect(sent?.selection?.text).toBe("chosen");
    expect(sent?.currentChapter.title).toBe("VI");
    expect(getReadingContextSnapshot("a")?.currentChapter.title).toBe("VII");
    expect(getReadingContextSnapshot("a")?.selection).toBeUndefined();
    expect(getReadingContextSnapshot("missing")).toBeNull();
    readingContextService.clearContext("a");
    expect(getReadingContextSnapshot()?.bookId).toBe("b");
    expect(getReadingContextSnapshot("a")).toBeNull();
  });

  it("keeps same-book readers isolated and rejects delayed versions", async () => {
    const base = { bookId: "a", readerSessionId: "left", fileHash: "v1", revision: 3 };
    await readingContextService.updateContext({ ...base, surroundingText: "left page" });
    await readingContextService.updateContext({
      ...base,
      readerSessionId: "right",
      surroundingText: "right page",
    });
    readingContextService.updateSelection(
      { text: "left selection", chapterIndex: 1, chapterTitle: "VI", cfi: "loc" },
      "a",
      "left",
    );
    await readingContextService.updateContext({
      ...base,
      revision: 2,
      surroundingText: "old page",
    });
    expect(getReadingContextSnapshot("a")).toBeNull();
    expect(getReadingContextSnapshot("a", "left")).toMatchObject({
      surroundingText: "left page",
      selection: { text: "left selection" },
    });
    expect(getReadingContextSnapshot("a", "right")?.selection).toBeUndefined();
    await readingContextService.updateContext({ ...base, fileHash: "v2", revision: 5 });
    expect(getReadingContextSnapshot("a", "left")?.selection).toBeUndefined();
    readingContextService.clearContext("a", "left");
    expect(getReadingContextSnapshot("a", "left")).toBeNull();
    expect(getReadingContextSnapshot("a", "right")?.surroundingText).toBe("right page");
    await readingContextService.flushSnapshot();
    const cli = JSON.parse(
      await readFile(join(root, "readany-store", "reader-context.json"), "utf8"),
    );
    expect(cli.readerSessionId).toBeUndefined();
    expect(cli.fileHash).toBeUndefined();
  });

  it("persists the latest context snapshot to disk", async () => {
    await readingContextService.updateContext({
      bookId: "book-1",
      bookTitle: "Book One",
      currentChapter: { index: 1, title: "Intro", href: "chapter-1.xhtml" },
      currentPosition: { cfi: "epubcfi(/6/2)", percentage: 0.25 },
      surroundingText: "hello world",
      operationType: "reading",
    });
    await readingContextService.flushSnapshot();

    const filePath = join(root, "readany-store", "reader-context.json");
    const written = JSON.parse(await readFile(filePath, "utf8"));

    expect(written).toMatchObject({
      bookId: "book-1",
      bookTitle: "Book One",
      currentChapter: { title: "Intro" },
      currentPosition: { cfi: "epubcfi(/6/2)", percentage: 0.25 },
      surroundingText: "hello world",
      recentHighlights: [
        { text: "Recent note", cfi: "epubcfi(/6/2)", note: "sticky" },
        { text: "Older note", cfi: "epubcfi(/6/4)", note: null },
      ],
      operationType: "reading",
    });
  });

  it("notifies subscribers with current and updated context", async () => {
    const received: Array<string | null> = [];

    const unsubscribe = readingContextService.subscribe((context) => {
      received.push(context?.bookId ?? null);
    });

    await readingContextService.updateContext({
      bookId: "book-1",
      bookTitle: "Book One",
      currentChapter: { index: 1, title: "Intro", href: "chapter-1.xhtml" },
      currentPosition: { cfi: "epubcfi(/6/2)", percentage: 0.25 },
    });

    await new Promise((resolve) => setTimeout(resolve, 70));
    unsubscribe();

    await readingContextService.updateContext({
      bookId: "book-2",
      bookTitle: "Book Two",
      currentChapter: { index: 1, title: "Intro", href: "chapter-1.xhtml" },
      currentPosition: { cfi: "epubcfi(/6/2)", percentage: 0.25 },
    });

    await new Promise((resolve) => setTimeout(resolve, 70));

    expect(received).toEqual([null, "book-1"]);
  });

  it("removes the snapshot when the context is cleared", async () => {
    await readingContextService.updateContext({
      bookId: "book-1",
      bookTitle: "Book One",
      currentChapter: { index: 1, title: "Intro", href: "chapter-1.xhtml" },
      currentPosition: { cfi: "epubcfi(/6/2)", percentage: 0.25 },
    });
    await readingContextService.flushSnapshot();

    readingContextService.clearContext();
    await readingContextService.flushSnapshot();

    const filePath = join(root, "readany-store", "reader-context.json");
    expect(readingContextService.getContext()).toBeNull();
    await expect(readFile(filePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not delete a missing snapshot during an empty clear", async () => {
    platform.deletedFiles.length = 0;

    readingContextService.clearContext();
    await readingContextService.flushSnapshot();

    expect(platform.deletedFiles).toEqual([]);
  });

  it("keeps the latest snapshot after rapid updates", async () => {
    mockedGetHighlights.mockResolvedValue([
      { text: "Initial", cfi: "epubcfi(/6/2)", note: null },
    ] as any);

    await readingContextService.updateContext({
      bookId: "book-1",
      bookTitle: "Book One",
      currentChapter: { index: 1, title: "Intro", href: "chapter-1.xhtml" },
      currentPosition: { cfi: "epubcfi(/6/2)", percentage: 0.25 },
      surroundingText: "first",
      operationType: "reading",
    });

    await readingContextService.updateContext({
      bookId: "book-1",
      bookTitle: "Book One",
      currentChapter: { index: 2, title: "Middle", href: "chapter-2.xhtml" },
      currentPosition: { cfi: "epubcfi(/6/4)", percentage: 0.5 },
      surroundingText: "second",
      operationType: "selecting",
    });

    await readingContextService.flushSnapshot();

    const filePath = join(root, "readany-store", "reader-context.json");
    const written = JSON.parse(await readFile(filePath, "utf8"));

    expect(written).toMatchObject({
      currentChapter: { index: 2, title: "Middle" },
      currentPosition: { cfi: "epubcfi(/6/4)", percentage: 0.5 },
      surroundingText: "second",
      operationType: "selecting",
    });
  });
});
