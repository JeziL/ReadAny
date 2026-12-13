import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AIConfig } from "../../types";
import { isOutputLimitTermination, streamReadingAgent } from "../agents/reading-agent";
import type { ToolDefinition } from "../tools";
import { getAvailableTools } from "../tools";

const createReactAgentMock = vi.hoisted(() => vi.fn());

vi.mock("@langchain/langgraph/prebuilt", () => ({
  createReactAgent: createReactAgentMock,
}));

vi.mock("../llm-provider", () => ({
  createChatModel: vi.fn(async () => ({
    stream: vi.fn(),
  })),
}));

function makeAIConfig(): AIConfig {
  return {
    endpoints: [
      {
        id: "endpoint-1",
        name: "Mock",
        provider: "custom",
        apiKey: "",
        baseUrl: "https://example.com/v1",
        models: ["mock-model"],
        modelsFetched: true,
      },
    ],
    activeEndpointId: "endpoint-1",
    activeModel: "mock-model",
    temperature: 0.7,
    maxTokens: 1000,
    slidingWindowSize: 8,
  };
}

beforeEach(() => {
  createReactAgentMock.mockReset();
  vi.useRealTimers();
});

describe("isOutputLimitTermination", () => {
  it.each([
    { response_metadata: { finish_reason: "length" } },
    { response_metadata: { finishReason: "max_tokens" } },
    { additional_kwargs: { finish_reason: "MAX_COMPLETION_TOKENS" } },
  ])("recognizes explicit output-limit finish reasons", (output) => {
    expect(isOutputLimitTermination(output)).toBe(true);
  });

  it("does not guess from normal completion metadata", () => {
    expect(isOutputLimitTermination({ response_metadata: { finish_reason: "stop" } })).toBe(false);
    expect(isOutputLimitTermination({ additional_kwargs: { finish_reason: "tool_calls" } })).toBe(
      false,
    );
    expect(isOutputLimitTermination(undefined)).toBe(false);
  });
});

describe("streamReadingAgent tool registration", () => {
  it("returns a friendly message without calling the model for oversized input", async () => {
    const events = [];

    for await (const event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools,
      },
      "a".repeat(32_001),
    )) {
      events.push(event);
    }

    expect(events).toEqual([{ type: "token", content: "内容过长，请分段提问。" }]);
    expect(createReactAgentMock).not.toHaveBeenCalled();
  });

  it("registers reading tools when only bookId is available", async () => {
    createReactAgentMock.mockReturnValue({
      streamEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: async function* () {
          // no-op stream
        },
      })),
    });

    const events = streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools,
      },
      "介绍一下这本书",
    );

    for await (const _event of events) {
      // drain stream
    }

    const call = createReactAgentMock.mock.calls[createReactAgentMock.mock.calls.length - 1]?.[0];
    const toolNames = (call.tools as ToolDefinition[]).map((tool) => tool.name);

    expect(toolNames).toContain("get_toc");
    expect(toolNames).toContain("search_book");
    expect(toolNames).toContain("read_chapter");
    expect(toolNames).not.toContain("resolveChapterReference");
  });

  it("registers tool schemas that can be represented as JSON Schema", async () => {
    createReactAgentMock.mockReturnValue({
      streamEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: async function* () {
          // no-op stream
        },
      })),
    });

    for await (const _event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools,
      },
      "介绍一下这本书",
    )) {
      // drain stream
    }

    const call = createReactAgentMock.mock.calls[createReactAgentMock.mock.calls.length - 1]?.[0];
    for (const registeredTool of call.tools as Array<{
      schema: Parameters<typeof z.toJSONSchema>[0];
    }>) {
      expect(() => z.toJSONSchema(registeredTool.schema)).not.toThrow();
    }
  });

  it("normalizes common string and JSON-shaped tool arguments before execution", async () => {
    createReactAgentMock.mockReturnValue({
      streamEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: async function* () {
          // no-op stream
        },
      })),
    });
    const execute = vi.fn(async () => ({ ok: true }));
    const tools: ToolDefinition[] = [
      {
        name: "flexibleTool",
        description: "Accept common model argument variants",
        parameters: {
          count: { type: "number", description: "Count", required: true },
          enabled: { type: "boolean", description: "Enabled", required: true },
          updates: { type: "string", description: "Updates JSON", required: true },
        },
        execute,
      },
    ];

    for await (const _event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools: () => tools,
      },
      "run tool",
    )) {
      // drain stream
    }

    const call = createReactAgentMock.mock.calls[createReactAgentMock.mock.calls.length - 1]?.[0];
    const registeredTool = (call.tools as Array<{ func: (input: unknown) => Promise<string> }>)[0];
    await registeredTool.func({ count: "3", enabled: "true", updates: { title: "New" } });

    expect(execute).toHaveBeenCalledWith({
      count: 3,
      enabled: true,
      updates: JSON.stringify({ title: "New" }),
    });
  });

  it("returns a structured error when a tool execution times out", async () => {
    createReactAgentMock.mockReturnValue({
      streamEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: async function* () {
          // no-op stream
        },
      })),
    });

    const tools: ToolDefinition[] = [
      {
        name: "slowTool",
        description: "A tool that never resolves",
        parameters: {},
        execute: () => new Promise(() => {}),
      },
    ];

    for await (const _event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools: () => tools,
        toolTimeoutMs: 1_000,
      },
      "search",
    )) {
      // drain stream
    }

    const call = createReactAgentMock.mock.calls[createReactAgentMock.mock.calls.length - 1]?.[0];
    const registeredTool = (
      call.tools as Array<{ name: string; func: (input: unknown) => Promise<string> }>
    ).find((tool) => tool.name === "slowTool");

    expect(registeredTool).toBeDefined();
    if (!registeredTool) throw new Error("Expected slowTool to be registered");

    vi.useFakeTimers();
    const result = registeredTool.func({});
    const pending = expect(result).resolves.toBe(
      JSON.stringify({
        status: "error",
        code: "TIMEOUT",
        retryable: true,
        error: 'Tool "slowTool" timed out after 1s',
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000);

    await pending;
  });

  it("keeps planning text and unverified legacy citation events out of the final response", async () => {
    createReactAgentMock.mockReturnValue({
      streamEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: async function* () {
          yield {
            event: "on_chat_model_stream",
            data: {
              chunk: {
                content: "I should register the citation before answering.",
              },
            },
          };
          yield {
            event: "on_chat_model_end",
            data: {
              output: {
                tool_calls: [
                  {
                    name: "addCitation",
                    args: {
                      citationIndex: 1,
                      chapterTitle: "Chapter 1",
                      chapterIndex: 0,
                      cfi: "epubcfi(/6/2)",
                      quotedText: "source text",
                    },
                  },
                ],
              },
            },
          };
          yield {
            event: "on_tool_start",
            name: "addCitation",
            data: {
              input: {
                citationIndex: 1,
                chapterTitle: "Chapter 1",
                chapterIndex: 0,
                cfi: "epubcfi(/6/2)",
                quotedText: "source text",
              },
            },
          };
          yield {
            event: "on_tool_end",
            name: "addCitation",
            data: {
              output: JSON.stringify({
                type: "citation",
                bookId: "book-1",
                chapterTitle: "Chapter 1",
                chapterIndex: 0,
                cfi: "epubcfi(/6/2)",
                text: "source text",
                citationIndex: 1,
              }),
            },
          };
          yield {
            event: "on_chat_model_stream",
            data: {
              chunk: {
                content: "Final answer with a registered citation.[1]",
              },
            },
          };
          yield {
            event: "on_chat_model_end",
            data: {
              output: {},
            },
          };
        },
      })),
    });

    const events = [];
    for await (const event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools,
      },
      "介绍一下这本书",
    )) {
      events.push(event);
    }

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "reasoning",
          content: "I should register the citation before answering.",
        }),
        expect.objectContaining({ type: "tool_call", name: "addCitation" }),
        expect.objectContaining({
          type: "token",
          content: "Final answer with a registered citation.[1]",
        }),
      ]),
    );
    expect(events).not.toContainEqual(expect.objectContaining({ type: "citation" }));
    expect(events).not.toContainEqual(
      expect.objectContaining({
        type: "token",
        content: "I should register the citation before answering.",
      }),
    );
  });

  it("emits Gemini OpenAI-compatible thought summaries from raw stream chunks", async () => {
    createReactAgentMock.mockReturnValue({
      streamEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: async function* () {
          yield {
            event: "on_chat_model_stream",
            data: {
              chunk: {
                content: "",
                additional_kwargs: {
                  __raw_response: {
                    choices: [
                      {
                        delta: {
                          extra_content: {
                            google: {
                              thought_summary: "I should inspect the current chapter first.",
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          };
          yield {
            event: "on_chat_model_end",
            data: {
              output: {
                tool_calls: [{ name: "read_chapter", args: { chapterId: "current" } }],
              },
            },
          };
        },
      })),
    });

    const events = [];
    for await (const event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools,
      },
      "总结当前章节",
    )) {
      events.push(event);
    }

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "reasoning",
          content: "I should inspect the current chapter first.",
        }),
        expect.objectContaining({ type: "tool_call", name: "read_chapter" }),
      ]),
    );
  });

  it("does not display Gemini thought signatures as reasoning text", async () => {
    createReactAgentMock.mockReturnValue({
      streamEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: async function* () {
          yield {
            event: "on_chat_model_stream",
            data: {
              chunk: {
                content: "",
                additional_kwargs: {
                  __raw_response: {
                    choices: [
                      {
                        delta: {
                          extra_content: {
                            google: {
                              thought_signature: "encrypted-signature",
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          };
        },
      })),
    });

    const events = [];
    for await (const event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: false,
        getAvailableTools,
      },
      "总结当前章节",
    )) {
      events.push(event);
    }

    expect(events).not.toContainEqual(
      expect.objectContaining({
        type: "reasoning",
        content: "encrypted-signature",
      }),
    );
  });

  it("keeps the same tools, prompt and budget across languages, tasks and index states", async () => {
    const streamEvents = vi.fn(async function* (_input: unknown, _options: unknown) {});
    createReactAgentMock.mockReturnValue({ streamEvents });
    const variants = [
      "总结这一章",
      "总结本章",
      "Summarize this chapter",
      "比较本章和第三章",
      "你好",
      "分析书中标签的含义",
    ];
    const configurations = [];
    for (const isVectorized of [true, false]) {
      for (const question of variants) {
        for await (const event of streamReadingAgent(
          {
            aiConfig: makeAIConfig(),
            book: null,
            bookId: "book-1",
            semanticContext: null,
            enabledSkills: [],
            isVectorized,
            getAvailableTools,
          },
          question,
        )) {
          expect(event.type).not.toBe("error");
        }
        const config = createReactAgentMock.mock.lastCall?.[0];
        configurations.push({
          prompt: config.prompt,
          tools: config.tools.map((t: { name: string; schema: z.ZodType }) => [
            t.name,
            z.toJSONSchema(t.schema),
          ]),
          budget: vi.mocked(streamEvents).mock.lastCall?.[1],
        });
      }
    }
    expect(configurations[0].tools.map(([name]: string[]) => name)).toContain("read_chapter");
    for (const config of configurations) expect(config).toEqual(configurations[0]);
  });

  it("reuses duplicate search requests within the same turn", async () => {
    const searchCalls: string[] = [];
    const searchTool: ToolDefinition = {
      name: "ragSearch",
      description: "Search book content",
      parameters: {
        query: { type: "string", description: "query", required: true },
      },
      execute: vi.fn(async (args) => {
        searchCalls.push(String(args.query || ""));
        return {
          results: [{ content: "result", chapterIndex: 1, chapter: "第1章" }],
          totalResults: 1,
        };
      }),
    };

    let capturedTools: any[] = [];
    createReactAgentMock.mockImplementation((config) => {
      capturedTools = config.tools;
      return {
        streamEvents: vi.fn(() => ({
          [Symbol.asyncIterator]: async function* () {
            // no-op stream
          },
        })),
      };
    });

    for await (const event of streamReadingAgent(
      {
        aiConfig: makeAIConfig(),
        book: null,
        bookId: "book-1",
        semanticContext: null,
        enabledSkills: [],
        isVectorized: true,
        getAvailableTools: () => [searchTool],
      },
      "主角是谁",
    )) {
      void event;
    }

    const wrappedSearchTool = capturedTools.find((tool) => tool.name === "ragSearch");
    expect(wrappedSearchTool).toBeDefined();

    const first = JSON.parse(await wrappedSearchTool.func({ query: "主角是谁" }));
    const second = JSON.parse(await wrappedSearchTool.func({ query: "主角是谁" }));
    const third = JSON.parse(await wrappedSearchTool.func({ query: "主角是谁" }));

    expect(first.totalResults).toBe(1);
    expect(second.totalResults).toBe(1);
    expect(third.totalResults).toBe(1);
    expect(third.repeatedToolCall).toBe(true);
    expect(third.stopToolCalls).toBe(true);
    expect(third.instruction).toContain("Stop calling tools now");
    expect(searchCalls).toEqual(["主角是谁"]);
  });
});
