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

function testTurn(model: FakeStreamingChatModel, supportsTools = true) {
  vi.mocked(createChatModel).mockResolvedValue(model);
  const onComplete = vi.fn();
  const onError = vi.fn();
  const onAbort = vi.fn();
  const stream = new StreamingChat();
  const options = {
    thread: {
      id: "t",
      title: "t",
      createdAt: 0,
      updatedAt: 0,
      bookId: "a",
      messages: [
        { id: "q", threadId: "t", role: "user" as const, content: "question", createdAt: 0 },
      ],
    },
    book: { id: "a", meta: { title: "A" }, fileHash: "v2", format: "epub" } as Book,
    snapshot: {
      bookId: "a",
      currentChapter: { title: "VI", index: 5 },
      currentPosition: { cfi: "epubcfi(/6/12)" },
      surroundingText: "visible",
    } as ReadingContext,
    aiConfig: {
      activeEndpointId: "e",
      endpoints: [{ id: "e", supportsTools }],
      slidingWindowSize: 8,
    } as AIConfig,
    enabledSkills: [],
    isVectorized: false,
    getAvailableTools: vi.fn(getAvailableTools),
    onToken: vi.fn(),
    onCitation: vi.fn(),
    onComplete,
    onError,
    onAbort,
  };
  return { options, stream };
}

it("resolves split visible sources on a text-only endpoint without registering tools", async () => {
  const model = new FakeStreamingChatModel({
    sleep: 0,
    chunks: [new AIMessageChunk("Answer [[cur"), new AIMessageChunk("rent]]")],
  });
  const { stream, options } = testTurn(model, false);
  await stream.stream(options);
  expect(options.onError).not.toHaveBeenCalled();
  expect(options.getAvailableTools).not.toHaveBeenCalled();
  expect(options.onComplete).toHaveBeenCalledWith("Answer [1]", undefined);
  expect(options.onCitation).toHaveBeenCalledWith(
    expect.objectContaining({ fileHash: "v2", text: "visible" }),
  );
});

it("never starts the model for a replaced edition", async () => {
  const { stream, options } = testTurn(new FakeStreamingChatModel({ sleep: 0 }));
  options.snapshot.fileHash = "v1";
  await stream.stream(options);
  expect(options.onError).toHaveBeenCalledOnce();
  expect(options.getAvailableTools).not.toHaveBeenCalled();
});

it("waits for persistence and never dispatches a second terminal event on a failed save", async () => {
  const { stream, options } = testTurn(
    new FakeStreamingChatModel({ sleep: 0, chunks: [new AIMessageChunk("ok")] }),
    false,
  );
  options.onComplete.mockRejectedValue(new Error("save failed"));
  await expect(stream.stream(options)).rejects.toThrow("save failed");
  expect(options.onComplete).toHaveBeenCalledOnce();
  expect(options.onAbort).not.toHaveBeenCalled();
  expect(options.onError).not.toHaveBeenCalled();
});

it("stops a pending stream once and preserves partial text", async () => {
  const { stream, options } = testTurn(
    new FakeStreamingChatModel({
      sleep: 0,
      chunks: [new AIMessageChunk("start"), new AIMessageChunk("late")],
    }),
    false,
  );
  options.onToken.mockImplementation(() => stream.abort());
  await stream.stream(options);
  expect(options.onAbort).toHaveBeenCalledExactlyOnceWith("start", undefined);
  expect(options.onComplete).not.toHaveBeenCalled();
  expect(options.onError).not.toHaveBeenCalled();
});

it("bounds simultaneous reads and correlates out-of-order results by provider ID", async () => {
  const model = new FakeStreamingChatModel({ sleep: 0 });
  model.bindTools = () => model;
  const generate = model._streamResponseChunks.bind(model);
  const ids = ["one", "two", "three", "four"];
  model._streamResponseChunks = async function* (messages, opts, manager) {
    model.chunks = messages.some((m) => m._getType() === "tool")
      ? [new AIMessageChunk("done")]
      : [
          new AIMessageChunk({
            content: "",
            tool_calls: ids.map((id) => ({
              type: "tool_call" as const,
              id,
              name: "read_chapter",
              args: { chapterId: id },
            })),
          }),
        ];
    yield* generate(messages, opts, manager);
  };
  const { stream, options } = testTurn(model);
  let active = 0;
  let peak = 0;
  const close = registerEpubReader(async () => ({
    chapters: ids.map((id, i) => ({ id, title: id, start: i, end: i })),
    async read(id) {
      active++;
      peak = Math.max(active, peak);
      await new Promise((resolve) => setTimeout(resolve, id === "one" ? 45 : 1));
      active--;
      return [{ text: id }];
    },
  }));
  const onToolResult = vi.fn();
  try {
    await stream.stream({ ...options, onToolResult });
    expect(options.onError).not.toHaveBeenCalled();
    expect(options.onComplete).toHaveBeenCalledOnce();
    expect(peak).toBe(3);
    expect(onToolResult.mock.calls[0][2]).not.toBe("one");
    for (const id of ids)
      expect(onToolResult).toHaveBeenCalledWith(
        "read_chapter",
        expect.objectContaining({ title: id }),
        id,
      );
  } finally {
    close();
  }
});

it("sends just the question and explicit attachments when the reader removes book context", async () => {
  const model = new FakeStreamingChatModel({ sleep: 0, chunks: [new AIMessageChunk("ok")] });
  const generate = model._streamResponseChunks.bind(model);
  let request = "";
  model._streamResponseChunks = async function* (messages, opts, manager) {
    request = JSON.stringify(messages.map((m) => m.content));
    yield* generate(messages, opts, manager);
  };
  const { stream, options } = testTurn(model);
  await stream.stream({
    ...options,
    detached: true,
    thread: {
      ...options.thread,
      memorySummary: "secret memory",
      messages: [
        { id: "1", threadId: "t", role: "user", content: "secret question", createdAt: 1 },
        { id: "2", threadId: "t", role: "assistant", content: "secret answer", createdAt: 2 },
        {
          ...options.thread.messages[0],
          partsOrder: [
            { type: "quote", id: "qt", text: "manual quote" },
            { type: "text", id: "text", text: "question" },
          ],
        },
      ],
    },
  });
  expect(options.onComplete).toHaveBeenCalledOnce();
  expect(options.getAvailableTools).not.toHaveBeenCalled();
  expect(request).toContain("manual quote");
  expect(request).not.toMatch(/secret|visible|epubcfi|chapter 6/);
});

it("applies the configured input budget inside the live graph before a follow-up model call", async () => {
  const model = new FakeStreamingChatModel({ sleep: 0 });
  model.bindTools = () => model;
  const generate = model._streamResponseChunks.bind(model);
  const requests: string[] = [];
  model._streamResponseChunks = async function* (messages, opts, manager) {
    requests.push(JSON.stringify(messages.map((m) => m.content)));
    model.chunks =
      requests.length === 1
        ? [
            new AIMessageChunk({
              content: "",
              tool_calls: [{ type: "tool_call", id: "c", name: "get_annotations", args: {} }],
            }),
          ]
        : [new AIMessageChunk("partial")];
    yield* generate(messages, opts, manager);
  };
  const { stream, options } = testTurn(model);
  options.aiConfig.endpoints[0].contextWindow = 4096;
  options.aiConfig.maxTokens = 1024;
  await stream.stream({
    ...options,
    getAvailableTools: () => [
      {
        name: "get_annotations",
        description: "notes",
        parameters: {},
        execute: async () => ({ notes: ["长".repeat(5000)] }),
      },
    ],
  });
  expect(options.onError).not.toHaveBeenCalled();
  expect(requests[1]).toContain("CONTEXT_LIMIT");
  expect(requests[1]).not.toContain("长长");
  expect(requests[1]).toContain("question");
});

it("can refine the first TOC page and cite chapter 125 on a vectorized book", async () => {
  const model = new FakeStreamingChatModel({ sleep: 0 });
  model.bindTools = () => model;
  const { stream, options } = testTurn(model);
  options.isVectorized = true;
  options.book.isVectorized = true;
  options.thread.messages[0].content =
    "请读取第一百二十五章，告诉我最后一份记录的暗号，并提供原文引用。";
  const chapters = Array.from({ length: 125 }, (_, i) => ({
    id: "entry-" + i,
    title: "第" + (i + 1) + "章",
    start: i,
    end: i,
  }));
  const text = "最后一份记录的暗号是琥珀星桥。";
  const read = vi.fn(async () => [{ text, cfi: "epubcfi(/6/250)" }]);
  const close = registerEpubReader(async () => ({ chapters, read }));
  const generate = model._streamResponseChunks.bind(model);
  model._streamResponseChunks = async function* (messages, opts, manager) {
    const results = messages
      .filter((m) => m._getType() === "tool")
      .map((m) => JSON.parse(String(m.content)));
    const step = results.length;
    if (step === 3) {
      expect(results[2].segments[0].text).toBe(text);
      model.chunks = [new AIMessageChunk("琥珀星桥 [[" + results[2].segments[0].sourceId + "]]")];
    } else {
      if (step === 1) expect(results[0]).toMatchObject({ nextPage: 2, totalPages: 3 });
      if (step === 2)
        expect(results[1]).toMatchObject({ status: "ok", total: 1, items: [{ title: "第125章" }] });
      model.chunks = [
        new AIMessageChunk({
          content: "",
          tool_calls: [
            {
              id: "lookup" + step,
              type: "tool_call",
              name: step === 2 ? "read_chapter" : "get_toc",
              args:
                step === 0
                  ? {}
                  : step === 1
                    ? { query: "第一百二十五章", cursor: "cur_unissued" }
                    : { chapterId: results[1].items[0].chapterId },
            },
          ],
        }),
      ];
    }
    yield* generate(messages, opts, manager);
  };
  try {
    await stream.stream(options);
    expect(options.onError).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledExactlyOnceWith("entry-124");
    expect(options.onCitation).toHaveBeenCalledWith(
      expect.objectContaining({ chapterTitle: "第125章", text }),
    );
    expect(options.onComplete).toHaveBeenCalledWith("琥珀星桥 [1]", expect.any(Array));
  } finally {
    close();
  }
});
