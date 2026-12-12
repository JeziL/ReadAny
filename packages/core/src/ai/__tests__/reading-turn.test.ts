import { AIMessageChunk } from "@langchain/core/messages";
import { FakeStreamingChatModel } from "@langchain/core/utils/testing";
import { expect, it, vi } from "vitest";
import { registerEpubReader } from "../../book-content";
import type { AIConfig, Book, ReadingContext } from "../../types";
import { createChatModel } from "../llm-provider";
import { StreamingChat } from "../streaming";
import { getAvailableTools } from "../tools";

vi.mock("../llm-provider", () => ({ createChatModel: vi.fn() }));

it("carries a frozen chapter through the actual LangGraph loop and stores only verified sources", async () => {
  const read = vi.fn(async () => [{ text: "original ending", cfi: "epubcfi(/6/4)" }]);
  const close = registerEpubReader(async () => ({
    chapters: [{ id: "six", title: "VI", start: 5, end: 6, href: "six.xhtml" }],
    read,
  }));
  const model = new FakeStreamingChatModel({ sleep: 0 });
  const turns: string[] = [];
  model.bindTools = () => model;
  const generate = model._streamResponseChunks.bind(model);
  model._streamResponseChunks = async function* (messages, options, manager) {
    turns.push(JSON.stringify(messages.map((m) => m.content)));
    model.chunks =
      turns.length === 1
        ? [
            new AIMessageChunk({
              content: "",
              tool_calls: [
                {
                  id: "read-6",
                  name: "read_chapter",
                  args: { chapterId: "current" },
                  type: "tool_call",
                },
              ],
            }),
          ]
        : [new AIMessageChunk("Conclusion [[s"), new AIMessageChunk("1]]")];
    yield* generate(messages, options, manager);
  };
  vi.mocked(createChatModel).mockResolvedValue(model);
  const complete = vi.fn();
  const citation = vi.fn();
  const error = vi.fn();
  try {
    await new StreamingChat().stream({
      thread: {
        id: "thread",
        title: "Test",
        bookId: "a",
        createdAt: 0,
        updatedAt: 0,
        messages: [
          { id: "m", role: "user", threadId: "thread", content: "总结这一章", createdAt: 0 },
        ],
      },
      book: { id: "a", format: "epub", meta: { title: "Book" } } as Book,
      snapshot: {
        bookId: "a",
        currentChapter: { index: 6, title: "VI", href: "six.xhtml" },
        currentPosition: { percentage: 50, cfi: "loc" },
        surroundingText: "page excerpt",
      } as ReadingContext,
      semanticContext: null,
      enabledSkills: [],
      isVectorized: false,
      aiConfig: { endpoints: [], slidingWindowSize: 8 } as unknown as AIConfig,
      getAvailableTools,
      onToken: vi.fn(),
      onComplete: complete,
      onCitation: citation,
      onError: error,
    });
    expect(error).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledExactlyOnceWith("six");
    expect(turns).toHaveLength(2);
    expect(turns[0]).toContain("page excerpt");
    expect(turns[1]).toContain("original ending");
    expect(citation).toHaveBeenCalledWith(
      expect.objectContaining({ bookId: "a", chapterTitle: "VI", citationIndex: 1 }),
    );
    expect(complete).toHaveBeenCalledWith("Conclusion [1]", [
      expect.objectContaining({ callId: "read-6", name: "read_chapter" }),
    ]);
    expect(JSON.stringify(complete.mock.calls)).not.toContain("original ending");
  } finally {
    close();
  }
});
