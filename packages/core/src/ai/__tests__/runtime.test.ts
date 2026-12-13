import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { expect, it, vi } from "vitest";
import type { Book, CitationPart, ReadingContext, Thread } from "../../types";
import { createToolCallPart } from "../../types/message";
import { convertToMessageV2 } from "../../utils/chat-utils";
import { processMessages } from "../message-pipeline";
import { ReadingSources, canOpenCitation } from "../reading-sources";
import { fitMessages, inputBudget } from "../runtime/window";
import { toolCallPartToMessageToolCall } from "../tool-call-state";
import { logAIEndpointDebug } from "../request-debug";

it("drops whole turns then replaces large results with paired notices, preserving current input", () => {
  const question = new HumanMessage("current");
  const call = new AIMessage({
    content: "",
    tool_calls: [{ id: "x", name: "read_chapter", args: { chapterId: "one" } }],
  });
  const result = new ToolMessage({
    tool_call_id: "x",
    content: JSON.stringify({ chapterId: "one", segments: ["汉".repeat(4000)] }),
  });
  const history = [new HumanMessage("old"), new AIMessage("answer"), question, call, result];
  const fitted = fitMessages(history, 500);
  expect(fitted.slice(0, 2)).toEqual([question, call]);
  expect(fitted[2]).toMatchObject({ tool_call_id: "x" });
  expect(String(fitted[2].content)).toContain("CONTEXT_LIMIT");
  expect(String(fitted[2].content)).not.toContain("汉");
  expect(String(result.content)).toContain("汉");
  expect(() => fitMessages([question], 1)).toThrow("Context window");
  expect(inputBudget(4096, 1000, "system", ["tool"])).toBeLessThan(4096 - 1000 - 512);
});

it("resolves split snapshot markers and checks replayed references against the file version", () => {
  const sources = new ReadingSources("v1");
  sources.addSnapshot({
    bookId: "a",
    currentChapter: { index: 1, title: "VI" },
    currentPosition: { cfi: "epubcfi(/6/4)" },
    surroundingText: "page",
  } as ReadingContext);
  expect(sources.push("result[")).toMatchObject({ text: "result" });
  expect(sources.push("[cur")).toMatchObject({ text: "" });
  const { text, citations } = sources.push("rent]][[s100]]");
  expect(text).toBe("[1]");
  expect(citations[0]).toMatchObject({ fileHash: "v1", text: "page" });
  const book = { id: "a", fileHash: "v1" } as Book;
  for (const entry of [
    { citations },
    {
      partsOrder: [
        { ...citations[0], type: "citation" },
        { type: "aborted", text: "Stopped" },
      ],
    },
  ]) {
    const citation = convertToMessageV2([entry])[0].parts[0] as CitationPart;
    expect(canOpenCitation(book, citation)).toBe(true);
    expect(canOpenCitation({ ...book, fileHash: "v2" }, citation)).toBe(false);
    expect(canOpenCitation({ ...book, id: "b" }, citation)).toBe(false);
    expect(canOpenCitation(book, { ...citation, cfi: "" })).toBe(false);
  }
});

it("replays previous chapter hints only for the matching edition, excluding orphaned answers", () => {
  const thread = {
    bookId: "a",
    messages: [
      { role: "assistant", content: "orphan" },
      { role: "user", content: "first" },
      {
        role: "assistant",
        content: "answer",
        partsOrder: [
          {
            type: "citation",
            bookId: "a",
            fileHash: "h",
            chapterTitle: "chapter 6",
            text: "original",
          },
        ],
        toolCalls: [
          {
            name: "read_chapter",
            status: "completed",
            result: { title: "VI", chapterId: "ch_6", fileHash: "h" },
          },
        ],
      },
      { role: "user", content: "follow-up" },
    ],
  } as Thread;
  const history = (fileHash: string, slidingWindowSize = 8) =>
    JSON.stringify(processMessages(thread, { slidingWindowSize, fileHash }));
  expect(history("h")).toContain("chapter 6");
  expect(history("h")).toContain("ch_6");
  expect(history("h")).not.toContain("orphan");
  expect(history("new")).not.toMatch(/original|ch_6/);
  expect(history("h", 2)).not.toMatch(/original|answer/);
});

it("does not copy notes, arguments or endpoint payloads into stored tool results or logs", () => {
  const part = createToolCallPart("getAnnotations", { query: "private" });
  part.result = { notes: [{ content: "private" }] };
  expect(JSON.stringify(toolCallPartToMessageToolCall(part))).not.toContain("private");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    logAIEndpointDebug("error", { apiKey: "private" } as never, {
      requestBodySummary: "private",
      responseBodyPreview: "private",
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  } finally {
    log.mockRestore();
  }
});

it("renders retired tools without reusing their arguments or raw results in follow-up requests", () => {
  const thread = {
    bookId: "a",
    messages: [
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: "answer",
        toolCalls: [
          {
            id: "old",
            name: "ragContext",
            args: { chapterIndex: 5 },
            result: { text: "private source" },
            status: "completed",
          },
          {
            id: "old2",
            name: "fallbackToc",
            args: {},
            result: { items: ["private heading"] },
            status: "completed",
          },
        ],
      },
      { role: "user", content: "follow-up" },
    ],
  } as Thread;
  const original = JSON.stringify(thread);
  expect(convertToMessageV2(thread.messages)[1].parts).toMatchObject([
    { type: "tool_call", name: "ragContext" },
    { type: "tool_call", name: "fallbackToc" },
    { type: "text", text: "answer" },
  ]);
  expect(processMessages(thread).messages).toEqual([
    { role: "user", content: "question" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "follow-up" },
  ]);
  expect(JSON.stringify(thread)).toBe(original);
});
