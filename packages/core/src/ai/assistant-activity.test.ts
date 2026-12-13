import { describe, expect, it } from "vitest";
import type { Part } from "../types/message";
import { formatActivityValue, splitAssistantActivity } from "./assistant-activity";

describe("assistant activity", () => {
  it("groups interleaved reasoning and tool calls in order without dropping answer parts", () => {
    const parts: Part[] = [
      { id: "r1", type: "reasoning", text: "Think", status: "completed", createdAt: 1 },
      {
        id: "t1",
        type: "tool_call",
        name: "search",
        args: {},
        result: "found",
        status: "completed",
        createdAt: 2,
      },
      { id: "answer", type: "text", text: "Answer", status: "running", createdAt: 3 },
      { id: "r2", type: "reasoning", text: "Think again", status: "running", createdAt: 4 },
      {
        id: "citation",
        type: "citation",
        bookId: "b",
        chapterTitle: "c",
        chapterIndex: 0,
        cfi: "x",
        text: "quote",
        status: "completed",
        createdAt: 5,
      },
    ];
    const { activity, content } = splitAssistantActivity(parts);
    expect(activity.map((part) => part.id)).toEqual(["r1", "t1", "r2"]);
    expect(content.map((part) => part.id)).toEqual(["answer", "citation"]);
    expect(activity[1]).toBe(parts[1]);
  });
  it("preserves full tool output and handles non-JSON values", () => {
    expect(formatActivityValue("a".repeat(600))).toHaveLength(600);
    expect(formatActivityValue({ count: 2 })).toContain('"count": 2');
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(formatActivityValue(circular)).toBe("[object Object]");
  });
});
