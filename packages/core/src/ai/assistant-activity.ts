import type { Part, ReasoningPart, ToolCallPart } from "../types/message";

export type AssistantActivityPart = ReasoningPart | ToolCallPart;

/** Keep the complete activity in its original order, separate from the answer. */
export function splitAssistantActivity(parts: Part[]): {
  activity: AssistantActivityPart[];
  content: Part[];
} {
  const activity: AssistantActivityPart[] = [];
  const content: Part[] = [];
  for (const part of parts) {
    if (part.type === "reasoning" || part.type === "tool_call") activity.push(part);
    else content.push(part);
  }
  return { activity, content };
}

/** Tool output is not necessarily JSON-serializable. */
export function formatActivityValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
