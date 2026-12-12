import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../system-prompt";

const context = {
  book: null,
  bookId: "a",
  semanticContext: null,
  userLanguage: "zh",
  memorySummary: "Secret ending 9876",
  snapshot: {
    bookId: "a",
    bookTitle: "A",
    currentChapter: { index: 4, title: "第六章", href: "06.xhtml" },
    currentPosition: { cfi: "location", percentage: 41 },
    surroundingText: "visible excerpt",
    recentHighlights: [],
    operationType: "reading" as const,
    timestamp: 1,
    selection: {
      text: "selection text",
      chapterTitle: "第六章",
      chapterIndex: 4,
      cfi: "selection",
    },
  },
};
describe("reading context", () => {
  it("provides facts without imposing a tool workflow", () => {
    const prompt = buildSystemPrompt(context);
    for (const value of [
      "第六章",
      "41",
      "selection text",
      "visible excerpt",
      "Secret ending 9876",
      "[[s1]]",
    ])
      expect(prompt).toContain(value);
    expect(prompt).not.toMatch(/resolveChapterReference|addCitation|ragSearch|Turn Focus|MUST use/);
  });
  it("never injects the last book into a different book or global chat", () => {
    for (const bookId of ["b", null])
      expect(buildSystemPrompt({ ...context, bookId })).not.toContain("第六章");
  });
  it("excludes memory when spoiler protection is enabled", () => {
    expect(buildSystemPrompt({ ...context, spoilerFree: true })).not.toContain(
      "Secret ending 9876",
    );
  });
});
