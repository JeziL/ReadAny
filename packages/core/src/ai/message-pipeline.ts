/**
 * Message processing pipeline
 * - Citation reference injection
 * - 8-message sliding window
 * - Context assembly
 */
import type { Message, Thread } from "../types";

interface PipelineConfig {
  slidingWindowSize: number; // default 8
}

export interface ProcessedMessage {
  role: "user" | "assistant";
  content: string;
  /** DeepSeek reasoning_content — needed for multi-turn tool-calling with reasoner models */
  reasoning?: string;
}

interface ProcessedMessages {
  messages: ProcessedMessage[];
}

const DEFAULT_CONFIG: PipelineConfig = {
  slidingWindowSize: 8,
};

/** Process a thread into messages ready for AI API call */
export function processMessages(
  thread: Thread,
  config: PipelineConfig = DEFAULT_CONFIG,
): ProcessedMessages {
  // Apply sliding window — keep last N messages
  const windowedMessages = applySlidingWindow(thread.messages, config.slidingWindowSize);

  // Process citations in messages, preserving reasoning for DeepSeek multi-turn
  const processed: ProcessedMessage[] = windowedMessages
    .filter((m) => m.role !== "system")
    .map((m) => {
      const msg: ProcessedMessage = {
        role: m.role as "user" | "assistant",
        content: injectCitations(m),
      };
      // Preserve reasoning content for assistant messages (needed by DeepSeek reasoner)
      if (m.role === "assistant" && m.reasoning && m.reasoning.length > 0) {
        msg.reasoning = m.reasoning.map((r) => r.content).join("\n");
      }
      return msg;
    });

  return { messages: processed };
}

/** Apply sliding window, keeping system messages + last N user/assistant pairs */
function applySlidingWindow(messages: Message[], windowSize: number): Message[] {
  if (messages.length <= windowSize) return messages;
  return messages.slice(-windowSize);
}

/** Inject citation references into message content */
function injectCitations(message: Message): string {
  if (!message.citations || message.citations.length === 0) {
    return message.content;
  }

  let content = message.content;
  for (const citation of message.citations) {
    // Append citation references at the end
    content += `\n\n> [${citation.chapterTitle}]: "${citation.text}"`;
  }
  return content;
}
