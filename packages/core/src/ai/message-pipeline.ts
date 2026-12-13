import type { Message, Thread } from "../types";
import { tokenCost } from "./runtime/window";

interface PipelineConfig {
  slidingWindowSize: number;
  fileHash?: string;
}

export interface ProcessedMessage {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
}

/** Index into the original array, including non-chat records counted by memoryMessageCount. */
export function historyStart(messages: Message[], windowSize: number) {
  let start = messages.length;
  let count = 0;
  let tokens = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "system") continue;
    tokens += tokenCost(messages[i].content);
    count++;
    if (start < messages.length && (count > windowSize || tokens > 8192)) break;
    if (messages[i].role === "user") start = i;
  }
  return start;
}

export function processMessages(thread: Thread, config: PipelineConfig = { slidingWindowSize: 8 }) {
  const start = historyStart(thread.messages, config.slidingWindowSize || 8);
  const messages: ProcessedMessage[] = [];
  for (const message of thread.messages.slice(start)) {
    if (message.role === "system") continue;
    const item: ProcessedMessage = { role: message.role, content: message.content };
    if (message.role === "user") {
      const quotes = message.partsOrder?.filter((p) => p.type === "quote");
      if (quotes?.length) {
        const question = message.partsOrder
          ?.filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        item.content = JSON.stringify({
          attachedExcerpts: quotes.map(({ text, source }) => ({ text, source })),
          question: question || "请帮我分析这段文本。",
        });
      }
    }
    if (message.role === "assistant") {
      // Historical references are hints, never live source IDs or proof of coverage.
      const citations = message.citations?.length
        ? message.citations
        : message.partsOrder?.filter((p) => p.type === "citation");
      const references = citations
        ?.filter(
          (p) =>
            thread.bookId &&
            p.bookId === thread.bookId &&
            (!p.fileHash || p.fileHash === config.fileHash),
        )
        .slice(0, 8)
        .map((p) => ({ chapter: p.chapterTitle, excerpt: p.text?.slice(0, 200) }));
      const chapters = message.toolCalls?.flatMap((tool) => {
        if (tool.name !== "read_chapter" || tool.status !== "completed") return [];
        const result = tool.result as
          | { title?: string; chapterId?: string; fileHash?: string }
          | undefined;
        if (!result?.title || (result.fileHash && result.fileHash !== config.fileHash)) return [];
        return [{ title: result.title, chapterId: result.chapterId }];
      });
      if (references?.length || chapters?.length)
        item.content += `\n${JSON.stringify({ previousReading: { chapters, references } })}`;
      if (message.reasoning?.length)
        item.reasoning = message.reasoning.map((r) => r.content).join("\n");
    }
    messages.push(item);
  }
  return { messages };
}
