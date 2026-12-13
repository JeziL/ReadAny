import { type BaseMessage, ToolMessage } from "@langchain/core/messages";

// Local estimate. Leave room for role framing, provider schema expansion and output.
export function tokenCost(text: string) {
  let cost = 0;
  for (const char of text) cost += char.charCodeAt(0) < 128 ? 0.25 : 1;
  return Math.ceil(cost);
}

export function inputBudget(
  window: number | undefined,
  output: number | undefined,
  prompt: string,
  schemas: unknown[],
) {
  const capacity = window && Number.isFinite(window) && window > 0 ? window : 32768;
  return (
    capacity -
    (output || 8192) -
    Math.max(512, Math.ceil(capacity * 0.05)) -
    tokenCost(prompt) -
    tokenCost(JSON.stringify(schemas))
  );
}

function messageCost(message: BaseMessage) {
  return (
    12 +
    tokenCost(
      JSON.stringify([
        message.content,
        message.additional_kwargs,
        "tool_calls" in message ? message.tool_calls : undefined,
      ]),
    )
  );
}

function omitResult(message: ToolMessage) {
  let pointer = {};
  try {
    const { chapterId, title, coverage } = JSON.parse(String(message.content));
    if (chapterId)
      pointer = { chapterId, title, scope: coverage?.scope, nextCursor: coverage?.nextCursor };
  } catch {
    // Non-JSON results still need a paired response.
  }
  return new ToolMessage({
    tool_call_id: message.tool_call_id,
    name: message.name,
    content: JSON.stringify({
      status: "error",
      code: "CONTEXT_LIMIT",
      ...pointer,
      message:
        "Evidence omitted for space. Report incomplete coverage or retrieve a smaller range.",
    }),
  });
}

/** Keep the current user input intact. Never split a tool batch or an older conversation turn. */
export function fitMessages(messages: BaseMessage[], budget: number) {
  const result = [...messages];
  let current = result.length - 1;
  while (current > 0 && result[current]._getType() !== "human") current--;
  let used = result.reduce((total, m) => total + messageCost(m), 0);
  let start = 0;
  while (used > budget && start < current) {
    do {
      used -= messageCost(result[start++]);
    } while (start < current && result[start]._getType() !== "human");
  }
  for (let i = current + 1; used > budget && i < result.length; i++) {
    const message = result[i];
    if (message._getType() !== "tool") continue;
    const pointer = omitResult(message as ToolMessage);
    const saved = messageCost(message) - messageCost(pointer);
    if (saved > 0) {
      result[i] = pointer;
      used -= saved;
    }
  }
  if (used > budget)
    throw new Error(
      "Context window too small. Shorten the request or increase the context window.",
    );
  return result.slice(start);
}
