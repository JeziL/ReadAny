import { AIMessage, HumanMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import i18n from "i18next";
import { z } from "zod";
import { tokenCost, fitMessages, inputBudget } from "../runtime/window";
import type { AIConfig, Book, SemanticContext, Skill } from "../../types";
import { createChatModel } from "../llm-provider";
import { ReadingSources } from "../reading-sources";
import { buildSystemPrompt } from "../system-prompt";
import { ThinkTagStreamParser } from "../think-tag-parser";
import type { ToolOptions } from "../tools";
import type { ToolDefinition, ToolParameter } from "../tools/tool-types";

const DEFAULT_TOOL_TIMEOUT_MS = 45_000;
const TOOL_EXECUTION_LIMIT = 24;
// pre-model hook, model, tool batch, plus a final turn for reporting gaps.
const DEFAULT_RECURSION_LIMIT = (TOOL_EXECUTION_LIMIT + 2) * 3;
const REPEATED_TOOL_CALL_LIMIT = 2;
const TOOL_TIMEOUT_MS_BY_NAME: Record<string, number> = {
  classifyBooks: 60_000,
  tagBooks: 30_000,
  manageBookTags: 30_000,
  updateBookMetadata: 30_000,
  manageBookGroups: 30_000,
  mindmap: 10_000,
};
const MAX_USER_INPUT_TOKENS = 8_000;
const USER_INPUT_TOO_LONG_MESSAGE = "内容过长，请分段提问。";

const OUTPUT_LIMIT_FINISH_REASONS = new Set([
  "length",
  "max_tokens",
  "max_completion_tokens",
  "token_limit",
]);

/**
 * Providers expose the stop reason in slightly different places. Only treat
 * explicit output-limit reasons as truncation: guessing from punctuation would
 * turn legitimate short answers into false failures.
 */
export function isOutputLimitTermination(output: unknown): boolean {
  if (!output || typeof output !== "object") return false;
  const record = output as Record<string, unknown>;
  const metadata = [record.response_metadata, record.additional_kwargs];

  return metadata.some((value) => {
    if (!value || typeof value !== "object") return false;
    const reason =
      (value as Record<string, unknown>).finish_reason ??
      (value as Record<string, unknown>).finishReason;
    return typeof reason === "string" && OUTPUT_LIMIT_FINISH_REASONS.has(reason.toLowerCase());
  });
}

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(",")}]`;

  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`).join(",")}}`;
}

function buildToolCacheKey(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}:${stableSerialize(args)}`;
}

function buildRepeatedToolCallResult(
  lastResult: unknown,
  toolName: string,
  reason: "duplicate" | "limit",
): Record<string, unknown> {
  const base =
    lastResult && typeof lastResult === "object" && !Array.isArray(lastResult)
      ? (lastResult as Record<string, unknown>)
      : lastResult === undefined
        ? {}
        : { previousResult: lastResult };
  return {
    ...base,
    repeatedToolCall: true,
    toolName,
    stopToolCalls: true,
    reason:
      reason === "duplicate"
        ? "This tool call repeats information already returned in this turn."
        : "Tool execution limit reached for this turn.",
    instruction:
      "Stop calling tools now. Use the tool results already available in the conversation to answer the user directly. If the available results are insufficient, ask one concise clarification question.",
  };
}

// --- Stream Event Types ---

export type AgentStreamEvent =
  | { type: "token"; content: string }
  | { type: "tool_call"; callId: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; callId: string; name: string; result: unknown }
  | {
      type: "reasoning";
      content: string;
      stepType: "thinking" | "planning" | "analyzing" | "deciding";
    }
  | {
      type: "citation";
      citation: {
        id: string;
        bookId: string;
        chapterTitle: string;
        chapterIndex: number;
        cfi: string;
        text: string;
        fileHash?: string;
        citationIndex?: number;
      };
    }
  | { type: "error"; error: string };

export interface ReadingAgentOptions {
  aiConfig: AIConfig;
  book: Book | null;
  bookId?: string | null;
  semanticContext: SemanticContext | null;
  enabledSkills: Skill[];
  isVectorized: boolean;
  deepThinking?: boolean;
  spoilerFree?: boolean;
  memorySummary?: string;
  snapshot?: ToolOptions["snapshot"];
  getAvailableTools: (options: ToolOptions) => ToolDefinition[];
  /** Abort signal for immediate cancellation */
  signal?: AbortSignal;
  /** Maximum time a single tool may run before returning an error result. */
  toolTimeoutMs?: number;
}

// --- Build Zod schema from ToolDefinition.parameters ---

function buildZodSchema(
  parameters: Record<string, ToolParameter>,
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [key, param] of Object.entries(parameters)) {
    let fieldSchema: z.ZodTypeAny;

    switch (param.type) {
      case "number":
        fieldSchema = z.union([z.number(), z.string()]).describe(param.description);
        break;
      case "boolean":
        fieldSchema = z.union([z.boolean(), z.string()]).describe(param.description);
        break;
      default:
        fieldSchema = /json/i.test(param.description)
          ? z
              .union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
              .describe(param.description)
          : z.string().describe(param.description);
        break;
    }

    if (!param.required) {
      // Some providers serialize every omitted optional field as null.
      fieldSchema = fieldSchema.nullish().describe(param.description);
    }

    shape[key] = fieldSchema;
  }

  return z.object(shape);
}

function normalizeToolInput(
  parameters: Record<string, ToolParameter>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = { ...input };
  for (const [key, param] of Object.entries(parameters)) {
    const value = normalized[key];
    if (!param.required && value == null) {
      delete normalized[key];
      continue;
    }
    if (param.type === "number" && typeof value === "string" && value.trim()) {
      const numberValue = Number(value);
      if (Number.isFinite(numberValue)) normalized[key] = numberValue;
    } else if (param.type === "boolean" && typeof value === "string") {
      const booleanValue = value.trim().toLowerCase();
      if (booleanValue === "true") normalized[key] = true;
      else if (booleanValue === "false") normalized[key] = false;
    } else if (
      param.type === "string" &&
      /json/i.test(param.description) &&
      (Array.isArray(value) || (value !== null && typeof value === "object"))
    ) {
      normalized[key] = JSON.stringify(value);
    }
  }
  return normalized;
}

// --- Tool Executor (error-safe wrapper) ---

class ToolTimeout extends Error {}

function withToolTimeout<T>(promise: Promise<T>, timeoutMs: number, toolName: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        new ToolTimeout(`Tool "${toolName}" timed out after ${Math.round(timeoutMs / 1000)}s`),
      );
    }, timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

function getToolTimeoutMs(tool: ToolDefinition, defaultTimeoutMs: number): number {
  return tool.timeoutMs ?? TOOL_TIMEOUT_MS_BY_NAME[tool.name] ?? defaultTimeoutMs;
}

async function executeTool(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  try {
    if (tool.waitsForConfirmation) return await tool.execute(args);
    return await withToolTimeout(Promise.resolve(tool.execute(args)), timeoutMs, tool.name);
  } catch (error) {
    const timedOut = error instanceof ToolTimeout;
    const code = timedOut ? "TIMEOUT" : "TOOL_FAILED";
    return {
      status: "error",
      code,
      retryable: timedOut && !tool.waitsForConfirmation,
      error: timedOut ? error.message : code,
    };
  }
}

function collectTextValues(value: unknown): string[] {
  if (typeof value === "string") return value ? [value] : [];
  if (!value || typeof value !== "object") return [];

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectTextValues(item));
  }

  const record = value as Record<string, unknown>;
  const values: string[] = [];
  for (const key of ["text", "content", "summary", "value"]) {
    values.push(...collectTextValues(record[key]));
  }
  return values;
}

function extractGeminiThoughtSummariesFromRaw(rawResponse: unknown): string[] {
  if (!rawResponse || typeof rawResponse !== "object") return [];

  const summaries: string[] = [];
  const visit = (value: unknown, keyHint = "") => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, keyHint);
      return;
    }

    const record = value as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
    const key = keyHint.toLowerCase();
    const isThoughtSummary =
      type === "thought_summary" ||
      type === "thinking_summary" ||
      key === "thought_summary" ||
      key === "thinking_summary";

    if (isThoughtSummary) {
      summaries.push(
        ...collectTextValues(record.text ?? record.content ?? record.summary ?? value),
      );
    }

    for (const [childKey, childValue] of Object.entries(record)) {
      const normalizedKey = childKey.toLowerCase();
      if (normalizedKey === "thought_signature" || normalizedKey === "signature") continue;
      if (normalizedKey === "thought_summary" || normalizedKey === "thinking_summary") {
        summaries.push(...collectTextValues(childValue));
        continue;
      }
      visit(childValue, childKey);
    }
  };

  visit(rawResponse);
  return summaries.filter((summary) => summary.trim().length > 0);
}

// --- Main Agent Function ---

export async function* streamReadingAgent(
  options: ReadingAgentOptions,
  userInput: string,
  history: Array<{ role: "user" | "assistant"; content: string; reasoning?: string }> = [],
): AsyncGenerator<AgentStreamEvent> {
  const {
    aiConfig,
    book,
    bookId,
    semanticContext,
    enabledSkills,
    isVectorized,
    deepThinking,
    spoilerFree,
    memorySummary,
    getAvailableTools,
    signal,
    toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  } = options;

  // Helper to check if aborted
  const isAborted = () => signal?.aborted ?? false;
  const effectiveBookId = book?.id || bookId || null;
  const snapshot = options.snapshot?.bookId === effectiveBookId ? options.snapshot : null;
  const sources = new ReadingSources(book?.fileHash);
  const activeEndpoint = aiConfig.endpoints.find((e) => e.id === aiConfig.activeEndpointId);
  const excerptsOnly = activeEndpoint?.supportsTools === false;
  const queue: Array<() => void> = [];
  let activeReads = 0;
  async function runTool(tool: ToolDefinition, args: Record<string, unknown>) {
    const timeout = getToolTimeoutMs(tool, toolTimeoutMs);
    if (tool.waitsForConfirmation) return executeTool(tool, args, timeout);
    if (activeReads >= 3) await new Promise<void>((resolve) => queue.push(resolve));
    else activeReads++;
    try {
      if (isAborted()) return { error: "CANCELLED" };
      return await executeTool(tool, args, timeout);
    } finally {
      const next = queue.shift();
      if (next) next();
      else activeReads--;
    }
  }
  const toolResultCache = new Map<string, unknown>();
  const toolExecutionCounts = new Map<string, number>();
  const lastToolResults = new Map<string, unknown>();
  let totalToolExecutions = 0;
  const pending = new Map<string, string>();
  const issued = new Set<string>();
  const providerCalls = new Map<string, string>();
  const starting: Array<{ id: string; name: string }> = [];
  const runs = new Map<string, string>();
  let nextCall = 0;
  try {
    // Early abort check
    if (isAborted()) return;

    // Reject oversized input before creating a model or making an API request.
    if (tokenCost(userInput.normalize("NFKC").trim()) > MAX_USER_INPUT_TOKENS) {
      yield { type: "token", content: USER_INPUT_TOO_LONG_MESSAGE };
      return;
    }

    if (book?.deletedAt || (snapshot?.fileHash && snapshot.fileHash !== book?.fileHash)) {
      yield {
        type: "error",
        error: "The book changed or is unavailable. Reopen it before asking again.",
      };
      return;
    }
    // Create chat model
    const model = await createChatModel(aiConfig, {
      temperature: deepThinking ? 1 : 0.7,
      maxTokens: aiConfig.maxTokens,
      streaming: true,
      deepThinking,
    });

    // Check abort after async operation
    if (isAborted()) return;

    const tools = excerptsOnly
      ? []
      : getAvailableTools({
          bookId: effectiveBookId,
          book,
          snapshot,
          sources,
          signal,
          isVectorized,
          enabledSkills,
          spoilerFree,
        });
    const systemPrompt = buildSystemPrompt({
      book,
      bookId: effectiveBookId,
      semanticContext,
      snapshot,
      spoilerFree,
      memorySummary,
      excerptsOnly: tools.length === 0,
      snapshotSources: snapshot ? sources.addSnapshot(snapshot) : undefined,
      userLanguage: i18n.language || "en",
    });

    // Build input messages (history + user input, without system — handled by agent prompt)
    // For DeepSeek reasoner, we must include reasoning_content in assistant messages
    // to avoid 400 errors during multi-turn tool-calling conversations.
    const isDeepSeek =
      activeEndpoint?.provider === "deepseek" ||
      activeEndpoint?.baseUrl?.includes("deepseek") ||
      aiConfig.activeModel?.toLowerCase().includes("deepseek") ||
      aiConfig.activeModel?.toLowerCase().includes("reasoner");

    const inputMessages: BaseMessage[] = [
      ...(spoilerFree ? [] : history).map((h) => {
        if (h.role === "user") {
          return new HumanMessage(h.content);
        }
        // For DeepSeek, include reasoning_content in additional_kwargs
        if (isDeepSeek && h.reasoning) {
          return new AIMessage({
            content: h.content,
            additional_kwargs: { reasoning_content: h.reasoning },
          });
        }
        return new AIMessage(h.content);
      }),
      new HumanMessage(userInput),
    ];

    // If no tools available, stream directly without agent graph
    if (tools.length === 0) {
      const { SystemMessage } = await import("@langchain/core/messages");
      const budget = inputBudget(
        activeEndpoint?.contextWindow,
        aiConfig.maxTokens,
        systemPrompt,
        [],
      );
      const allMessages = [new SystemMessage(systemPrompt), ...fitMessages(inputMessages, budget)];
      const stream = await model.stream(allMessages, { signal });
      const thinkTagParser = new ThinkTagStreamParser();
      function* emitAnswer(chunk: string, flush = false): Generator<AgentStreamEvent> {
        const resolved = sources.push(chunk, flush);
        for (const citation of resolved.citations) yield { type: "citation", citation };
        if (resolved.text) yield { type: "token", content: resolved.text };
      }
      const emittedGeminiThoughtSummaries = new Set<string>();
      let truncated = false;
      for await (const chunk of stream) {
        if (isAborted()) return;
        truncated ||= isOutputLimitTermination(chunk);
        for (const summary of extractGeminiThoughtSummariesFromRaw(
          chunk.additional_kwargs?.__raw_response,
        )) {
          if (emittedGeminiThoughtSummaries.has(summary)) continue;
          emittedGeminiThoughtSummaries.add(summary);
          yield { type: "reasoning", content: summary, stepType: "thinking" };
        }

        const content = chunk.content;
        if (typeof content === "string" && content) {
          for (const event of thinkTagParser.push(content)) {
            if (event.type === "token") {
              yield* emitAnswer(event.content);
            } else {
              yield { type: "reasoning", content: event.content, stepType: "thinking" };
            }
          }
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === "text" && typeof block.text === "string" && block.text) {
              for (const event of thinkTagParser.push(block.text)) {
                if (event.type === "token") {
                  yield* emitAnswer(event.content);
                } else {
                  yield { type: "reasoning", content: event.content, stepType: "thinking" };
                }
              }
            } else if (block.type === "thinking") {
              const thinkingContent = [block.text, block.thinking, block.content].find(
                (value): value is string => typeof value === "string" && value.length > 0,
              );
              if (thinkingContent) {
                yield { type: "reasoning", content: thinkingContent, stepType: "thinking" };
              }
            }
          }
        }

        const reasoningContent = chunk.additional_kwargs?.reasoning_content;
        if (typeof reasoningContent === "string" && reasoningContent) {
          yield { type: "reasoning", content: reasoningContent, stepType: "thinking" };
        }
      }
      for (const event of thinkTagParser.flush()) {
        if (event.type === "token") {
          yield* emitAnswer(event.content);
        } else {
          yield { type: "reasoning", content: event.content, stepType: "thinking" };
        }
      }
      yield* emitAnswer("", true);
      if (truncated)
        yield {
          type: "error",
          error:
            "The model reached its output limit before finishing. Increase Max Tokens or try again.",
        };
      return;
    }

    // Build LangChain tools with proper Zod schemas
    const { DynamicStructuredTool } = await import("@langchain/core/tools");
    const langChainTools = tools.map((tool) => {
      const schema = buildZodSchema(tool.parameters);
      return new DynamicStructuredTool({
        name: tool.name,
        description: tool.description,
        schema,
        func: async (input) => {
          const toolInput = normalizeToolInput(tool.parameters, input as Record<string, unknown>);
          for (const [key, param] of Object.entries(tool.parameters)) {
            const value = toolInput[key];
            if (
              (!param.required && value === undefined) ||
              (param.type === "string" && typeof value === "string") ||
              (param.type === "number" && Number.isFinite(value)) ||
              (param.type === "boolean" && typeof value === "boolean")
            )
              continue;
            return JSON.stringify({
              status: "error",
              code: "INVALID_ARGUMENT",
              error: "INVALID_ARGUMENT",
              field: key,
              retryable: false,
            });
          }
          const { reasoning: _reasoning, ...changes } = toolInput;
          const progressKey = buildToolCacheKey(tool.name, changes);
          const previousExecutions = toolExecutionCounts.get(progressKey) ?? 0;
          if (previousExecutions >= REPEATED_TOOL_CALL_LIMIT) {
            return JSON.stringify(
              buildRepeatedToolCallResult(lastToolResults.get(progressKey), tool.name, "duplicate"),
            );
          }
          if (totalToolExecutions >= TOOL_EXECUTION_LIMIT) {
            return JSON.stringify(
              buildRepeatedToolCallResult(lastToolResults.get(progressKey), tool.name, "limit"),
            );
          }
          toolExecutionCounts.set(progressKey, previousExecutions + 1);
          totalToolExecutions += 1;

          if (isAborted()) return JSON.stringify({ error: "CANCELLED" });
          // The promise is cached before awaiting so concurrent identical reads share work.
          let task = toolResultCache.get(progressKey);
          if (!task) {
            task = runTool(tool, toolInput);
            toolResultCache.set(progressKey, task);
          }
          const result = await task;
          if (result && typeof result === "object" && "retryable" in result && result.retryable) {
            toolResultCache.delete(progressKey);
          }
          lastToolResults.set(progressKey, result);
          return JSON.stringify(result);
        },
      });
    });

    const budget = inputBudget(
      activeEndpoint?.contextWindow,
      aiConfig.maxTokens,
      systemPrompt,
      langChainTools.map(({ name, description, schema }) => ({
        name,
        description,
        parameters: z.toJSONSchema(schema),
      })),
    );
    // Only alter this invocation's input. The graph retains paired calls and results.
    const agent = createReactAgent({
      llm: model,
      tools: langChainTools,
      prompt: systemPrompt,
      preModelHook: ({ messages }) => ({ llmInputMessages: fitMessages(messages, budget) }),
    });

    const eventStream = agent.streamEvents(
      { messages: inputMessages },
      {
        version: "v2",
        recursionLimit: DEFAULT_RECURSION_LIMIT,
        signal,
      },
    );

    let sawToolChunk = false;

    // Helper to race iterator next() against abort signal
    const raceNext = async (iterator: AsyncIterator<unknown>): Promise<IteratorResult<unknown>> => {
      if (isAborted()) {
        return { done: true, value: undefined };
      }
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<IteratorResult<unknown>>((resolve) => {
        const handler = () => {
          signal?.removeEventListener("abort", handler);
          resolve({ done: true, value: undefined });
        };
        onAbort = handler;
        signal?.addEventListener("abort", handler);
      });
      try {
        return await Promise.race([iterator.next(), abortPromise]);
      } finally {
        // The next event normally arrives before cancellation. Do not retain
        // an abort listener for every streamed event in that case.
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
    };

    const iterator = eventStream[Symbol.asyncIterator]();
    let eventResult = await raceNext(iterator);
    let turnTextBuffer = "";
    const emittedGeminiThoughtSummaries = new Set<string>();

    function* flushBufferedTurnText(hasToolCalls: boolean): Generator<AgentStreamEvent> {
      if (!turnTextBuffer) return;
      const parser = new ThinkTagStreamParser();
      const events = [...parser.push(turnTextBuffer), ...parser.flush()];
      turnTextBuffer = "";
      for (const event of events) {
        if (event.type === "reasoning") {
          yield { type: "reasoning", content: event.content, stepType: "thinking" };
        } else if (hasToolCalls) {
          yield { type: "reasoning", content: event.content, stepType: "thinking" };
        } else {
          const resolved = sources.resolve(event.content);
          for (const citation of resolved.citations) yield { type: "citation", citation };
          yield { type: "token", content: resolved.text };
        }
      }
    }

    while (!eventResult.done) {
      const event = eventResult.value as any;
      // Check for abort at each iteration
      if (isAborted()) return;

      // Token streaming from model
      if (event.event === "on_chat_model_stream") {
        const chunk = event.data?.chunk;
        if (chunk) {
          for (const summary of extractGeminiThoughtSummariesFromRaw(
            chunk.additional_kwargs?.__raw_response,
          )) {
            if (emittedGeminiThoughtSummaries.has(summary)) continue;
            emittedGeminiThoughtSummaries.add(summary);
            yield { type: "reasoning", content: summary, stepType: "thinking" };
          }

          const content = chunk.content;

          // Buffer normal text until the model turn ends. If the same turn also
          // calls tools, that text is tool-planning chatter rather than final
          // answer text and must not be streamed into the response body.
          if (typeof content === "string" && content) {
            turnTextBuffer += content;
          } else if (Array.isArray(content)) {
            // Handle Anthropic-style content blocks (text + thinking)
            for (const block of content) {
              if (block.type === "text" && typeof block.text === "string" && block.text) {
                turnTextBuffer += block.text;
              } else if (block.type === "thinking") {
                // Anthropic may return thinking content in different fields
                // Try block.text first (most common), then block.thinking, then block.content
                const thinkingContent = [block.text, block.thinking, block.content].find(
                  (value): value is string => typeof value === "string" && value.length > 0,
                );
                if (thinkingContent) {
                  yield { type: "reasoning", content: thinkingContent, stepType: "thinking" };
                }
              }
            }
          }

          // Handle DeepSeek reasoning_content from @langchain/deepseek
          // ChatDeepSeek puts reasoning_content in additional_kwargs.reasoning_content
          const reasoningContent = chunk.additional_kwargs?.reasoning_content;
          if (typeof reasoningContent === "string" && reasoningContent) {
            yield { type: "reasoning", content: reasoningContent, stepType: "thinking" };
          }

          if (chunk.tool_call_chunks?.length) sawToolChunk = true;
        }
      }

      if (event.event === "on_chat_model_end") {
        const output = event.data?.output;
        const toolCalls = output?.tool_calls ?? output?.additional_kwargs?.tool_calls ?? [];
        const hasToolCalls = sawToolChunk || toolCalls.length > 0;
        sawToolChunk = false;
        for (const flushedEvent of flushBufferedTurnText(hasToolCalls)) {
          yield flushedEvent;
        }

        if (isOutputLimitTermination(output)) {
          yield {
            type: "error",
            error:
              "The model reached its output limit before finishing. Increase Max Tokens or try again.",
          };
          return;
        }

        // Partial argument chunks have no reliable ID or complete tool name.
        // Register once, using the provider call ID and LangChain run ID.
        for (const tc of toolCalls) {
          const name = tc.name ?? tc.function?.name;
          if (!name) continue;
          let callId = tc.id;
          while (!callId || issued.has(callId)) callId = `call-${++nextCall}`;
          issued.add(callId);
          if (tc.id) providerCalls.set(tc.id, callId);
          const raw = tc.args ?? tc.function?.arguments;
          let args = {};
          try {
            args = typeof raw === "string" ? JSON.parse(raw) : (raw ?? {});
          } catch {
            // The provider may return malformed arguments. Never execute them here.
          }
          pending.set(callId, name);
          starting.push({ id: callId, name });
          yield { type: "tool_call", callId, name, args };
        }
      }

      if (event.event === "on_tool_start") {
        const name = event.name;
        const providerId = providerCalls.get(event.data?.input?.tool_call_id);
        const index = starting.findIndex((call) =>
          providerId ? call.id === providerId : call.name === name,
        );
        const callId =
          index >= 0
            ? starting.splice(index, 1)[0].id
            : providerId || event.run_id || `call-${++nextCall}`;
        if (event.run_id) runs.set(event.run_id, callId);
        if (!pending.has(callId)) {
          pending.set(callId, name);
          yield { type: "tool_call", callId, name, args: event.data?.input ?? {} };
        }
      }

      if (event.event === "on_tool_end") {
        const providerId = providerCalls.get(event.data?.output?.tool_call_id);
        const callId = providerId || runs.get(event.run_id);
        if (!callId || pending.get(callId) !== event.name) {
          eventResult = await raceNext(iterator);
          continue;
        }
        pending.delete(callId);
        runs.delete(event.run_id);
        let result: unknown = event.data?.output;
        // ToolMessage objects need to have their content extracted
        const resultContent = (result as any)?.content ?? (result as any)?.lc_kwargs?.content;
        if (resultContent !== undefined) {
          result = resultContent;
        }
        try {
          if (typeof result === "string") result = JSON.parse(result);
        } catch {
          /* keep as string */
        }

        // UI and synchronized history only need progress, never chapter bodies.
        if (result && typeof result === "object" && "status" in result && result.status === "ok") {
          const { chapterId, title, coverage, results, items, totalMatches } = result as Record<
            string,
            unknown
          >;
          const progress = coverage as
            | { scope?: string; complete?: boolean; scanned?: number; total?: number }
            | undefined;
          result = {
            status: "ok",
            title,
            chapterId,
            fileHash: book?.fileHash,
            coverage: progress && {
              scope: progress.scope,
              complete: progress.complete,
              scanned: progress.scanned,
              total: progress.total,
            },
            totalMatches,
            count: Array.isArray(results)
              ? results.length
              : Array.isArray(items)
                ? items.length
                : undefined,
          };
        }
        yield { type: "tool_result", callId, name: event.name, result };
      }

      // Get next event
      eventResult = await raceNext(iterator);
    }
  } catch (error) {
    if (isAborted()) return;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const isRecursionError = /Recursion limit/i.test(errorMessage);
    if (isRecursionError) {
      const noticeResult = {
        notice: "本轮检索步骤过多，没有稳定完成。请换个更具体的问法，或直接重试一次。",
        reason: errorMessage,
      };
      for (const [callId, name] of pending) {
        yield { type: "tool_result", callId, name, result: noticeResult };
      }
      yield {
        type: "token",
        content: "本轮检索步骤过多，没有稳定完成。请换个更具体的问法，或直接重试一次。",
      };
      return;
    }
    yield { type: "error", error: errorMessage };
  }
}

// --- Legacy exports for compatibility ---

export { buildSystemPrompt };
