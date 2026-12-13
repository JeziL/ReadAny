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

it("can list the protected directory and read ten earlier chapters serially in one turn", async () => {
  const chapters = Array.from({ length: 12 }, (_, index) => ({
    id: `ch_${index + 1}`,
    title: `第${index + 1}章`,
    start: index,
    end: index,
  }));
  const read = vi.fn(async () => [{ text: "unrestricted body" }]);
  const readThrough = vi.fn(async (id: string) => [{ text: `body of ${id}.` }]);
  const close = registerEpubReader(async () => ({
    chapters,
    read,
    chaptersThrough: async (boundary) => chapters.slice(0, boundary.sectionIndex + 1),
    readThrough,
  }));
  const model = new FakeStreamingChatModel({ sleep: 0 });
  model.bindTools = () => model;
  const generate = model._streamResponseChunks.bind(model);
  // Exercise the full tool loop including the last synthesis turn. Use the
  // IDs actually returned by the directory instead of guessing IDs.
  model._streamResponseChunks = async function* (messages, options, manager) {
    const results = messages
      .filter((m) => m._getType() === "tool")
      .map((m) => JSON.parse(String(m.content)));
    const step = results.length;
    expect(JSON.stringify(messages.map((m) => m.content))).not.toContain("第12章");
    if (step === 11) {
      for (const [i, result] of results.slice(1).entries()) {
        expect(result).toMatchObject({
          title: chapters[i].title,
          segments: [{ text: `body of ${chapters[i].id}.` }],
          coverage: { scope: "chapter", complete: true },
        });
      }
      model.chunks = [new AIMessageChunk("Ten chapters received")];
    } else {
      model.chunks = [
        new AIMessageChunk({
          content: "",
          tool_calls: [
            {
              id: `call_${step}`,
              type: "tool_call",
              name: step === 0 ? "get_toc" : "read_chapter",
              args: step === 0 ? {} : { chapterId: results[0].items[step - 1].chapterId },
            },
          ],
        }),
      ];
    }
    yield* generate(messages, options, manager);
  };
  vi.mocked(createChatModel).mockResolvedValue(model);
  const complete = vi.fn();
  const error = vi.fn();
  try {
    await new StreamingChat().stream({
      thread: {
        id: "t",
        title: "Test",
        bookId: "a",
        createdAt: 0,
        updatedAt: 0,
        messages: [
          {
            id: "m",
            role: "user",
            threadId: "t",
            content: "总结一下此前10章的主要剧情",
            createdAt: 0,
          },
        ],
      },
      book: { id: "a", format: "epub", meta: { title: "Book" } } as Book,
      snapshot: {
        bookId: "a",
        currentChapter: { index: 10, title: "第11章", href: "" },
        currentPosition: { percentage: 90, cfi: "page" },
        surroundingText: "当前页",
      } as ReadingContext,
      spoilerFree: true,
      semanticContext: null,
      enabledSkills: [],
      isVectorized: false,
      aiConfig: { endpoints: [], slidingWindowSize: 8 } as unknown as AIConfig,
      getAvailableTools,
      onToken: vi.fn(),
      onComplete: complete,
      onError: error,
    });
    expect(error).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith("Ten chapters received", expect.any(Array));
    expect(readThrough.mock.calls.map(([id]) => id)).toEqual(
      chapters.slice(0, 10).map((c) => c.id),
    );
    expect(read).not.toHaveBeenCalled();
  } finally {
    close();
  }
});
