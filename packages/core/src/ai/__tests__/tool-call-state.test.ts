import { describe, expect, it } from "vitest";
import { createToolCallPart } from "../../types/message";
import {
  applyToolResultToParts,
  getBookSearchLabel,
  getChapterReadLabel,
  getToolLabel,
  markRunningToolCallPartsAsError,
} from "../tool-call-state";

describe("tool call state helpers", () => {
  it.each([
    ["ragToc", "get_toc"],
    ["ragSearch", "search_book"],
    ["fallbackChapterContext", "read_chapter"],
    ["listBooks", "search_library"],
    ["getAnnotations", "get_annotations"],
  ])("keeps the display label of historical %s", (saved, current) => {
    expect(getToolLabel(saved)).toBe(getToolLabel(current));
  });

  it("labels a scoped page as read portion only", () => {
    const part = createToolCallPart("read_chapter", { chapterId: "current" });
    applyToolResultToParts([part], part.name, {
      title: "VI",
      coverage: { scope: "chapter_prefix", complete: false },
    });
    expect(getChapterReadLabel(part)).toEqual({ key: "toolLabels.chapterPrefix", title: "VI" });
  });
  it.each([true, false])("reports chapter coverage when complete is %s", (complete) => {
    const part = createToolCallPart("read_chapter", { chapterId: "current" });
    expect(getChapterReadLabel(part)).toBeUndefined();
    applyToolResultToParts([part], part.name, { title: "VI", coverage: { complete } });
    expect(getChapterReadLabel(part)).toEqual({
      key: complete ? "toolLabels.chapterComplete" : "toolLabels.chapterPartial",
      title: "VI",
    });
  });

  it("shows full, partial and index-only coverage independently from page size", () => {
    for (const [scope, complete, key] of [
      ["book", true, "searchFull"],
      ["book", false, "searchPartial"],
      ["index", false, "searchIndexOnly"],
    ] as const) {
      const part = createToolCallPart("search_book", { query: "lake" });
      applyToolResultToParts([part], part.name, {
        count: 5,
        totalMatches: 7,
        coverage: { scope, complete, scanned: complete ? 125 : 124, total: 125 },
      });
      const label = getBookSearchLabel(part);
      expect(label?.key).toBe(`toolLabels.${key}`);
      if (scope === "book") expect(label?.values.matches).toBe(7);
    }
  });
  it("pairs simultaneous reads of different chapters by call ID", () => {
    const first = createToolCallPart("read_chapter", { chapterId: "A" });
    const second = createToolCallPart("read_chapter", { chapterId: "B" });
    applyToolResultToParts([first, second], "read_chapter", { title: "A" }, 123, first.id);
    expect(first.result).toEqual({ title: "A" });
    expect(second.status).toBe("running");
  });

  it("marks a failed tool result as an error instead of leaving it running", () => {
    const part = createToolCallPart("fallbackToc", { bookId: "book-1" });

    const updated = applyToolResultToParts(
      [part],
      "fallbackToc",
      { error: "fallbackToc is not available" },
      456,
    );

    expect(updated).toBe(part);
    expect(part.status).toBe("error");
    expect(part.error).toBe("fallbackToc is not available");
    expect(part.updatedAt).toBe(456);
  });

  it("marks a successful tool result as completed", () => {
    const part = createToolCallPart("fallbackSearch", { query: "confucius" });

    applyToolResultToParts([part], "fallbackSearch", { hits: [] }, 456);

    expect(part.status).toBe("completed");
    expect(part.error).toBeUndefined();
    expect(part.result).toEqual({ hits: [] });
  });

  it("marks running tool calls as failed when the stream errors", () => {
    const runningPart = createToolCallPart("fallbackChapterContext", { chapterIndex: 1 });
    const completedPart = createToolCallPart("fallbackSearch", { query: "AI" });
    completedPart.status = "completed";
    completedPart.result = { hits: [] };

    markRunningToolCallPartsAsError([runningPart, completedPart], "Model stream failed", 789);

    expect(runningPart.status).toBe("error");
    expect(runningPart.error).toBe("Model stream failed");
    expect(runningPart.updatedAt).toBe(789);
    expect(completedPart.status).toBe("completed");
    expect(completedPart.error).toBeUndefined();
  });
});
