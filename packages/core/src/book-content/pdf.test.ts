import { describe, expect, it } from "vitest";
import { resolveCurrentChapter } from "./index";
import { pdfDocument } from "./pdf";

describe("physical PDF pages", () => {
  it.each(
    [
      [
        {
          index: 0,
          content: "a b",
          totalPages: 4,
          segments: [
            { cfi: "page:1", text: "a" },
            { cfi: "page:3", text: "b" },
          ],
        },
      ],
      [
        { index: 0, content: "a", totalPages: 4, segments: [{ cfi: "epubcfi(/6/2)", text: "a" }] },
        { index: 2, content: "b", totalPages: 4, segments: [{ cfi: "epubcfi(/6/6)", text: "b" }] },
      ],
    ].map((groups) => ({ groups })),
  )("never expands a page into a gap", async ({ groups }) => {
    const doc = pdfDocument(groups);
    expect(() => resolveCurrentChapter(doc.chapters, { index: 1, href: "" })).toThrow(
      "NO_CURRENT_LOCATION",
    );
    const current = resolveCurrentChapter(doc.chapters, { index: 2, href: "" });
    expect(current.id).toBe("page-3");
    await expect(doc.read(current.id)).resolves.toEqual([{ text: "b", cfi: "page:3" }]);
    await expect(doc.search?.({ query: "b", exact: true, offset: 0 })).resolves.toMatchObject({
      counts: [0, -1, 1, -1],
      results: [{ cfi: "page:3", sectionIndex: 2 }],
    });
  });

  it("identifies a PDF without a text layer", () => {
    expect(() => pdfDocument([])).toThrow("NO_TEXT_LAYER");
  });
});
