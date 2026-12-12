import { DOMParser } from "@xmldom/xmldom";
import { describe, expect, it, vi } from "vitest";
import { openFoliateDocument } from "./foliate";
import { resolveCurrentChapter } from "./index";

function section(id: string, body = id) {
  return {
    id,
    createDocument: vi.fn(
      async () =>
        new DOMParser().parseFromString(
          `<html><body>${body}</body></html>`,
          "application/xhtml+xml",
        ) as unknown as Document,
    ),
  };
}
const cfi = { fromRange: () => "", joinIndir: () => "" };

describe("EPUB logical chapters", () => {
  it("lists > 100 entries without reading a body or confusing duplicate basenames", async () => {
    const sections = Array.from({ length: 125 }, (_, i) => section(`vol${i}/start.xhtml`));
    const doc = openFoliateDocument(
      { sections, toc: sections.map(({ id }) => ({ label: "Part", href: id })) },
      cfi,
    );
    expect(doc.chapters).toHaveLength(125);
    expect(sections.every((s) => s.createDocument.mock.calls.length === 0)).toBe(true);
    expect(await doc.read(doc.chapters[100].id)).toEqual([{ text: "vol100/start.xhtml" }]);
    expect(sections.filter((s) => s.createDocument.mock.calls.length > 0)).toEqual([sections[100]]);
  });

  it("clips fragments, joins multiple files and preserves inline text exactly once", async () => {
    const sections = [
      section("a", "<p>前言</p><h2 id='one'>第一章</h2><p>A <b>bold</b> idea</p>"),
      section("b", "<div>中<ruby>文<rt>wen</rt></ruby></div>"),
      section("c", "<p>结尾</p><p id='two'>第二章</p><p id='three'>第三章</p>"),
      section("d"),
    ];
    const doc = openFoliateDocument(
      {
        sections,
        toc: [
          { href: "a#one", label: "第一章" },
          { href: "c#two", label: "第二章" },
          { href: "c#three", label: "第三章" },
        ],
      },
      cfi,
    );
    const chapter = resolveCurrentChapter(doc.chapters, { index: 1, href: "a#one" });
    expect((await doc.read(chapter.id)).map((s) => s.text)).toEqual([
      "第一章",
      "A bold idea",
      "中文",
      "结尾",
    ]);
    expect(sections[3].createDocument).not.toHaveBeenCalled();
    expect(() => resolveCurrentChapter(doc.chapters, { index: 2, href: "" })).toThrow(
      "AMBIGUOUS_CHAPTER",
    );
    const second = resolveCurrentChapter(doc.chapters, { index: 2, href: "c#two" });
    expect((await doc.read(second.id)).map((s) => s.text)).toEqual(["第二章"]);
  });
  it("retains parent ranges and picks the child at a shared anchor", async () => {
    const sections = [section("a"), section("b"), section("c")];
    const doc = openFoliateDocument(
      {
        sections,
        toc: [
          {
            href: "a",
            label: "Volume",
            subitems: [
              { href: "a", label: "I" },
              { href: "b", label: "II" },
            ],
          },
          { href: "c", label: "End" },
        ],
      },
      cfi,
    );
    expect(resolveCurrentChapter(doc.chapters, { index: 0, href: "a" }).title).toBe("I");
    expect((await doc.read(doc.chapters[0].id)).map((s) => s.text)).toEqual(["a", "b"]);
    expect(doc.chapters[2].path).toEqual(["Volume"]);
  });
  it("does not silently report missing text or a missing anchor as a complete chapter", async () => {
    const doc = openFoliateDocument(
      {
        sections: [section("a"), section("b", "")],
        toc: [
          { href: "a#missing", label: "I" },
          { href: "b", label: "II" },
        ],
      },
      cfi,
    );
    await expect(doc.read(doc.chapters[0].id)).rejects.toThrow("MISSING_ANCHOR");
    await expect(doc.read(doc.chapters[1].id)).rejects.toThrow("NO_TEXT_LAYER");
  });
});

describe("EPUB full-text search", () => {
  it("scans each spine item once even with nested ranges, missing anchors and front matter", async () => {
    const sections = [
      section("a", "<p>target front</p><p id='one'>target one</p><p id='two'>target two</p>"),
      section("b", "<p>target tail</p>"),
      section("c", "<p>target last</p>"),
    ];
    const doc = openFoliateDocument(
      {
        sections,
        toc: [
          {
            href: "a#one",
            label: "Volume",
            subitems: [
              { href: "a#one", label: "One" },
              { href: "a#two", label: "Two" },
            ],
          },
          { href: "b#missing", label: "Broken" },
          { href: "c", label: "Last" },
        ],
      },
      cfi,
    );
    const page = await doc.search?.({ query: "target", exact: true, offset: 0 });
    expect(page?.counts).toEqual([3, 1, 1]);
    expect(page?.results.map((r) => r.text)).toEqual([
      "target front",
      "target one",
      "target two",
      "target tail",
      "target last",
    ]);
    expect(page?.results.map((r) => r.title)).toEqual([
      "Section 1",
      "One",
      "Two",
      "Section 2",
      "Last",
    ]);
    for (const s of sections) expect(s.createDocument).toHaveBeenCalledTimes(1);
  });
  it("reaches the final spine without a TOC and reports unreadable sections", async () => {
    const sections = Array.from({ length: 125 }, (_, i) =>
      section(String(i), i === 124 ? "后记独有" : "其他"),
    );
    sections[12].createDocument.mockRejectedValueOnce(new Error("unreadable"));
    const doc = openFoliateDocument({ sections }, cfi);
    const page = await doc.search?.({ query: "后记独有", exact: true, offset: 0 });
    expect(page?.results).toMatchObject([
      { sectionIndex: 124, title: "Section 125", text: "后记独有" },
    ]);
    expect(page?.counts[12]).toBe(-1);
    expect(page?.counts).toHaveLength(125);
  });
});

describe("spoiler-protected search", () => {
  function prefixDocument() {
    const later = section("later", "<p>白鹭：下一章结局</p>");
    const sections = [
      section("past", "<p>白鹭从湖面飞过</p>"),
      {
        ...section("now", "<p>白鹭飞回</p><p>白鹭：本页之后的秘密</p><p id='later'>白鹭的未来</p>"),
        cfi: "epubcfi(/6/4)",
      },
      later,
    ];
    const through = { sectionIndex: 1, cfi: "epubcfi(/6/4!/4/4,/1:0,/1:2)", visibleText: "白鹭" };
    const resolveCFI = () => ({
      index: 1,
      anchor: (doc: Document) => {
        const endContainer = doc.getElementsByTagName("p")[1].firstChild;
        return {
          endContainer,
          endOffset: 2,
          toString: () => "白鹭",
          comparePoint: (node: Node) =>
            node === endContainer ? 0 : node === doc.getElementById("later") ? 1 : -1,
        } as unknown as Range;
      },
    });
    const doc = openFoliateDocument(
      {
        sections,
        resolveCFI,
        toc: [
          { href: "past", label: "Earlier" },
          { href: "now", label: "Here" },
          { href: "now#later", label: "未来章节标题" },
          { href: "later", label: "下一章结局" },
        ],
      },
      { fromRange: () => "range", joinIndir: () => through.cfi },
    );
    return { doc, through, later, sections };
  }
  const request = { query: "白鹭", exact: true, offset: 0 };
  it("scopes titles, guessed IDs and original chapter text at the same verified boundary", async () => {
    const { doc, through, later } = prefixDocument();
    const toc = await doc.chaptersThrough?.(through);
    expect(toc?.map((c) => c.title)).toEqual(["Earlier", "Here"]);
    expect(await doc.readThrough?.("ch_1", through)).toMatchObject([{ text: "白鹭从湖面飞过" }]);
    expect(await doc.readThrough?.("ch_2", through)).toMatchObject([
      { text: "白鹭飞回" },
      { text: "白鹭" },
    ]);
    for (const id of ["ch_3", "ch_4", "fake"])
      await expect(doc.readThrough?.(id, through)).rejects.toThrow("CHAPTER_NOT_FOUND");
    const wrong = { ...through, visibleText: "other" };
    await expect(doc.chaptersThrough?.(wrong)).rejects.toThrow("UNVERIFIED_POSITION");
    await expect(doc.readThrough?.("ch_2", wrong)).rejects.toThrow("UNVERIFIED_POSITION");
    expect(later.createDocument).not.toHaveBeenCalled();
  });
  it("clips the current text node before matching, counting, citing or paging", async () => {
    const { doc, through, later } = prefixDocument();
    const page = await doc.searchPrefix?.(request, through);
    expect(page?.counts).toEqual([1, 2]);
    expect(page?.results).toMatchObject([
      { text: "白鹭从湖面飞过", position: "before_page" },
      { text: "白鹭飞回", position: "before_page" },
      { text: "白鹭", position: "overlaps_page" },
    ]);
    expect(JSON.stringify(page)).not.toMatch(/秘密|未来|结局/);
    const future = await doc.searchPrefix?.({ ...request, query: "秘密" }, through);
    expect(future?.totalMatches).toBe(0);
    expect(later.createDocument).not.toHaveBeenCalled();
  });
  it("keeps only verified sections when the visible range does not match", async () => {
    const { doc, through, later } = prefixDocument();
    const page = await doc.searchPrefix?.(request, { ...through, visibleText: "different" });
    expect(page?.counts).toEqual([1, -1]);
    expect(page?.results).toHaveLength(1);
    expect(later.createDocument).not.toHaveBeenCalled();
  });
  it("does not open any section for a mismatched spine CFI", async () => {
    const { doc, through, sections } = prefixDocument();
    await expect(async () =>
      doc.searchPrefix?.(request, { ...through, cfi: "epubcfi(/6/6!/4/2)" }),
    ).rejects.toThrow("NO_CURRENT_LOCATION");
    for (const item of sections) expect(item.createDocument).not.toHaveBeenCalled();
  });
});
