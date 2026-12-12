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
