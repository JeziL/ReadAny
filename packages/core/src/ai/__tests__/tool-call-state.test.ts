import { describe, expect, it } from "vitest";
import { createToolCallPart } from "../../types/message";
import {
  applyToolResultToParts,
  getChapterReadLabel,
  markRunningToolCallPartsAsError,
} from "../tool-call-state";

describe("tool call state helpers", () => {
  it.each([true, false])("reports chapter coverage when complete is %s", (complete) => {
    const part = createToolCallPart("read_chapter", { chapterId: "current" });
    expect(getChapterReadLabel(part)).toBeUndefined();
    applyToolResultToParts([part], part.name, { title: "VI", coverage: { complete } });
    expect(getChapterReadLabel(part)).toEqual({
      key: complete ? "toolLabels.chapterComplete" : "toolLabels.chapterPartial",
      title: "VI",
    });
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
