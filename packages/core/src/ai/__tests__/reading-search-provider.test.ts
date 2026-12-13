import { afterEach, expect, it, vi } from "vitest";
import { registerEpubReader } from "../../book-content";
import type { AIConfig, Book, ReadingContext } from "../../types";
import { StreamingChat } from "../streaming";
import { getAvailableTools } from "../tools";

interface RequestBody {
  tools: {
    type: string;
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[];
  messages: { role: string; content: string; tool_call_id?: string }[];
}
afterEach(() => vi.unstubAllGlobals());

function stream(deltas: Record<string, unknown>[], finish_reason: string) {
  const data = [...deltas, {}].map(
    (delta, index) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: 1,
        model: "test",
        choices: [
          { index: 0, delta, finish_reason: index === deltas.length ? finish_reason : null },
        ],
      })}\n\n`,
  );
  return new Response(`${data.join("")}data: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

// Intercept at the HTTP boundary so the real provider has to serialize tools,
// parse fragmented function calls, and return the result to the model.
async function runCall(
  provider: string,
  args: Record<string, unknown>,
  spoilerFree = false,
  name = "search_book",
) {
  const calls: RequestBody[] = [];
  const read = vi.fn(async () => [{ text: "湖面白鹭", cfi: "epubcfi(/6/4)" }]);
  const searchPrefix = vi.fn(async () => ({
    counts: [1],
    totalMatches: 1,
    results: [{ text: "先前的白鹭", title: "VI", sectionIndex: 0, cfi: "epubcfi(/6/2)" }],
  }));
  const close = registerEpubReader(async () => ({
    chapters: [{ id: "six", title: "VI", start: 0, end: 0 }],
    read,
    searchPrefix,
    chaptersThrough: async () => [{ id: "six", title: "VI", start: 0, end: 0 }],
    readThrough: async () => [{ text: "当前页" }],
  }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push((await new Request(input, init).json()) as RequestBody);
    const json = JSON.stringify(args);
    if (calls.length === 1)
      return stream(
        [
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                index: 0,
                id: "call_s",
                type: "function",
                function: { name, arguments: "" },
              },
            ],
          },
          { tool_calls: [{ index: 0, function: { arguments: json.slice(0, 8) } }] },
          { tool_calls: [{ index: 0, function: { arguments: json.slice(8) } }] },
        ],
        "tool_calls",
      );
    return stream([{ role: "assistant", content: "answer" }], "stop");
  });
  const error = vi.fn();
  const complete = vi.fn();
  const onToolCall = vi.fn();
  const onToolResult = vi.fn();
  try {
    await new StreamingChat().stream({
      thread: {
        id: "t",
        title: "Test",
        bookId: "a",
        createdAt: 0,
        updatedAt: 0,
        messages: [
          { id: "m", role: "user", threadId: "t", content: "白鹭出现在哪些章节？", createdAt: 0 },
        ],
      },
      book: { id: "a", format: "epub", meta: { title: "Book" } } as Book,
      aiConfig: {
        endpoints: [
          {
            id: "e",
            provider,
            name: "test",
            apiKey: "fake",
            baseUrl: "https://example.invalid/v1",
            models: ["test"],
          },
        ],
        activeEndpointId: "e",
        activeModel: "test",
        maxTokens: 2048,
        temperature: 0.1,
        slidingWindowSize: 8,
      } as AIConfig,
      snapshot: {
        bookId: "a",
        currentChapter: { index: 0, title: "VI", href: "six" },
        currentPosition: { cfi: "epubcfi(/6/2!/4/2)", percentage: 4 },
        surroundingText: "当前页",
      } as ReadingContext,
      getAvailableTools,
      enabledSkills: [],
      isVectorized: false,
      spoilerFree,
      onToken: vi.fn(),
      onError: error,
      onComplete: complete,
      onToolCall,
      onToolResult,
    });
  } finally {
    close();
  }
  return { calls, read, searchPrefix, error, complete, onToolCall, onToolResult };
}
it.each(["custom", "deepseek", "google"])(
  "advertises and executes book search through %s",
  async (provider) => {
    const { calls, error, read, onToolCall, onToolResult, complete } = await runCall(provider, {
      query: "白鹭",
    });
    expect(error).not.toHaveBeenCalled();
    const tool = calls[0].tools.find((t) => t.function.name === "search_book");

    expect(tool?.function.parameters).toMatchObject({
      type: "object",
      required: ["query"],
      properties: { query: { type: "string" } },
    });
    expect(read).toHaveBeenCalledExactlyOnceWith("six");
    expect(onToolCall).toHaveBeenCalledExactlyOnceWith("search_book", { query: "白鹭" }, "call_s");
    expect(onToolResult).toHaveBeenCalledExactlyOnceWith(
      "search_book",
      expect.objectContaining({ totalMatches: 1 }),
      "call_s",
    );
    expect(calls[1].messages.find((m) => m.role === "tool")?.content).toContain("湖面白鹭");
    expect(complete).toHaveBeenCalledTimes(1);
  },
);
it("handles omitted optional fields serialized as null", async () => {
  const { error, read, calls } = await runCall("custom", {
    query: "白鹭",
    exact: null,
    cursor: null,
  });
  expect(error).not.toHaveBeenCalled();
  expect(calls[1]?.messages.find((m) => m.role === "tool")?.content).toContain("湖面白鹭");
  expect(read).toHaveBeenCalledTimes(1);
});
it.each(["custom", "deepseek", "google"])(
  "offers prefix search and sends back scoped results through %s",
  async (provider) => {
    const { calls, error, read, searchPrefix, onToolResult } = await runCall(
      provider,
      { query: "白鹭", exact: true },
      true,
    );
    expect(error).not.toHaveBeenCalled();
    expect(calls[0].tools.map((t) => t.function.name)).toEqual([
      "get_toc",
      "read_chapter",
      "read_passage",
      "search_book",
      "mindmap",
      "getSkills",
    ]);
    expect(
      calls[0].tools.find((t) => t.function.name === "search_book")?.function.description,
    ).toContain("earlier chapters");
    expect(searchPrefix).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ query: "白鹭", exact: true }),
      { sectionIndex: 0, cfi: "epubcfi(/6/2!/4/2)", visibleText: "当前页" },
      expect.anything(),
    );
    expect(read).not.toHaveBeenCalled();
    const response = calls[1].messages.find((m) => m.role === "tool");
    expect(response?.content).toContain("先前的白鹭");
    expect(onToolResult).toHaveBeenCalledWith(
      "search_book",
      expect.objectContaining({
        coverage: expect.objectContaining({ scope: "read_prefix", complete: true }),
      }),
      "call_s",
    );
  },
);

it.each([
  ["get_toc", { query: null, page: null }, "six"],
  ["read_chapter", { chapterId: "current", maxTokens: null, cursor: null }, "chapter_prefix"],
  ["read_passage", { anchor: "current", before: null, after: null }, "当前页"],
  ["getSkills", { task: null }, "availableSkills"],
  ["mindmap", { title: "A", markdown: "# A" }, "markdown"],
] as const)(
  "executes %s without invented required arguments or unrestricted reads",
  async (name, args, expected) => {
    const { calls, error, read, onToolResult } = await runCall("custom", args, true, name);
    expect(error).not.toHaveBeenCalled();
    expect(calls[1]?.messages.find((m) => m.role === "tool")?.content).toContain(expected);
    expect(onToolResult).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  },
);

it("exposes page numbers for TOC navigation and keeps opaque cursors on body reads and searches", async () => {
  const { calls, error } = await runCall("custom", { page: "1" }, false, "get_toc");
  expect(error).not.toHaveBeenCalled();
  const schema = (name: string) =>
    calls[0].tools.find((t) => t.function.name === name)?.function.parameters.properties;
  expect(schema("get_toc")).toHaveProperty("page");
  expect(schema("get_toc")).not.toHaveProperty("cursor");
  expect(schema("read_chapter")).toHaveProperty("cursor");
  expect(schema("search_book")).toHaveProperty("cursor");
  expect(calls[1].messages.find((m) => m.role === "tool")?.content).toContain('"page":1');
});
