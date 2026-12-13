/**
 * AI Streaming service — handles streaming chat completions
 * Uses LangGraph reading agent for unified model support with tool calling.
 * Supports OpenAI-compatible, Anthropic Claude, and Google Gemini providers.
 */
import type { AIConfig, Book, SemanticContext, Skill, Thread } from "../types";
import { streamReadingAgent } from "./agents/reading-agent";
import type { ReadingAgentOptions } from "./agents/reading-agent";
import { processMessages } from "./message-pipeline";
import { getToolResultError } from "./tool-result";

export interface StreamingOptions {
  detached?: boolean;
  thread: Thread;
  book: Book | null;
  bookId?: string | null;
  semanticContext: SemanticContext | null;
  enabledSkills: Skill[];
  isVectorized: boolean;
  aiConfig: AIConfig;
  deepThinking?: boolean;
  spoilerFree?: boolean;
  getAvailableTools: ReadingAgentOptions["getAvailableTools"];
  snapshot?: ReadingAgentOptions["snapshot"];
  onToken: (token: string) => void;
  onComplete: (
    fullText: string,
    toolCalls?: Array<{
      name: string;
      args: Record<string, unknown>;
      result?: unknown;
      error?: string;
    }>,
  ) => void;
  onAbort?: (
    fullText: string,
    toolCalls?: Array<{
      name: string;
      args: Record<string, unknown>;
      result?: unknown;
      error?: string;
    }>,
  ) => void;
  onError: (error: Error) => void;
  onToolCall?: (toolName: string, args: Record<string, unknown>, callId: string) => void;
  onToolResult?: (toolName: string, result: unknown, callId: string) => void;
  onReasoning?: (
    content: string,
    type?: "thinking" | "planning" | "analyzing" | "deciding",
  ) => void;
  onCitation?: (citation: {
    id: string;
    bookId: string;
    chapterTitle: string;
    chapterIndex: number;
    cfi: string;
    text: string;
    fileHash?: string;
    citationIndex?: number;
  }) => void;
}

export class StreamingChat {
  private abortController = new AbortController();

  get signal() {
    return this.abortController.signal;
  }

  async stream(options: StreamingOptions): Promise<void> {
    const signal = this.signal;
    let terminal = false;
    const finish = async (callback: () => unknown) => {
      if (terminal) return;
      terminal = true;
      await callback();
    };
    let fullText = "";
    if (signal.aborted) {
      await finish(() => options.onAbort?.(""));
      return;
    }

    const { messages } = processMessages(options.thread, {
      fileHash: options.book?.fileHash,
      slidingWindowSize:
        options.detached || options.spoilerFree ? 1 : options.aiConfig.slidingWindowSize,
    });

    const userInput = messages[messages.length - 1]?.content || "";
    const history = messages.slice(0, -1).map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
      reasoning: m.reasoning,
    }));

    try {
      const toolCalls: Array<{
        callId: string;
        name: string;
        args: Record<string, unknown>;
        result?: unknown;
        error?: string;
      }> = [];

      const stream = streamReadingAgent(
        {
          aiConfig: options.aiConfig,
          book: options.detached ? null : options.book,
          bookId: options.detached
            ? null
            : options.book?.id || options.bookId || options.thread.bookId || null,
          snapshot: options.detached ? null : options.snapshot,
          semanticContext: options.detached ? null : options.semanticContext,
          enabledSkills: options.enabledSkills,
          isVectorized: options.isVectorized,
          deepThinking: options.deepThinking,
          spoilerFree: options.spoilerFree,
          memorySummary: options.detached ? undefined : options.thread.memorySummary,
          getAvailableTools: options.detached ? () => [] : options.getAvailableTools,
          signal,
        },
        userInput,
        history,
      );

      // Helper to race iterator next() against abort signal
      const raceNext = async (
        iterator: AsyncIterator<unknown>,
      ): Promise<IteratorResult<unknown>> => {
        if (signal.aborted) {
          return { done: true, value: undefined };
        }
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<IteratorResult<unknown>>((resolve) => {
          const handler = () => {
            signal.removeEventListener("abort", handler);
            resolve({ done: true, value: undefined });
          };
          onAbort = handler;
          signal.addEventListener("abort", handler);
        });
        try {
          return await Promise.race([iterator.next(), abortPromise]);
        } finally {
          // iterator.next() usually wins. Remove its unused abort listener so a
          // long conversation does not accumulate one listener per event.
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
      };

      const iterator = stream[Symbol.asyncIterator]();
      let eventResult = await raceNext(iterator);

      while (!eventResult.done) {
        const event = eventResult.value as any;

        if (signal.aborted) {
          await finish(() =>
            options.onAbort?.(fullText, toolCalls.length > 0 ? toolCalls : undefined),
          );
          return;
        }

        switch (event.type) {
          case "token":
            fullText += event.content;
            options.onToken(event.content);
            break;

          case "tool_call":
            options.onToolCall?.(event.name, event.args, event.callId);
            toolCalls.push({ callId: event.callId, name: event.name, args: event.args });
            break;

          case "tool_result": {
            options.onToolResult?.(event.name, event.result, event.callId);
            const existingTc = toolCalls.find((tc) => tc.callId === event.callId);
            if (existingTc) {
              existingTc.result = event.result;
              existingTc.error = getToolResultError(event.result) || undefined;
            }
            break;
          }

          case "reasoning":
            options.onReasoning?.(event.content, event.stepType);
            break;

          case "citation":
            options.onCitation?.(event.citation);
            break;

          case "error":
            await finish(() => options.onError(new Error(event.error)));
            return;
        }

        eventResult = await raceNext(iterator);
      }

      // If loop exited due to abort, call onAbort
      if (signal.aborted) {
        await finish(() =>
          options.onAbort?.(fullText, toolCalls.length > 0 ? toolCalls : undefined),
        );
      } else {
        const incompleteToolCalls = toolCalls.filter((toolCall) => toolCall.result === undefined);
        if (incompleteToolCalls.length > 0) {
          await finish(() =>
            options.onError(
              new Error(
                "The response stream ended before its tool call completed. Please try again.",
              ),
            ),
          );
          return;
        }
        await finish(() =>
          options.onComplete(fullText, toolCalls.length > 0 ? toolCalls : undefined),
        );
      }
    } catch (error) {
      if (terminal) throw error;
      if (signal.aborted) await finish(() => options.onAbort?.(fullText));
      else await finish(() => options.onError(error as Error));
    }
  }

  abort(): void {
    this.abortController?.abort();
  }
}

export function createMessageId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createThreadId(): string {
  return `thread-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
