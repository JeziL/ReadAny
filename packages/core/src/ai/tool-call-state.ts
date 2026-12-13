import type { Part, ToolCallPart } from "../types/message";
import { getToolResultError } from "./tool-result";

function persistedProgress(part: ToolCallPart) {
  const result = part.result;
  if (!result || typeof result !== "object") return undefined;
  const data = result as Record<string, unknown>;
  if (["read_chapter", "read_passage", "search_book", "get_toc"].includes(part.name)) {
    const { status, chapterId, title, fileHash, coverage, count, totalMatches, code } = data;
    return { status, chapterId, title, fileHash, coverage, count, totalMatches, code };
  }
  // Mind maps have their own part. Never persist raw notes, skill prompts or write payloads.
  const { success, total, found, movedCount } = data;
  return { success, total, found, movedCount };
}

export function toolCallPartToMessageToolCall(part: ToolCallPart) {
  return {
    id: part.id,
    name: part.name,
    args: {},
    result: persistedProgress(part),
    status: part.status,
    error: part.error,
    notice: part.notice,
  };
}

export function applyToolResultToParts(
  parts: Part[],
  name: string,
  result: unknown,
  now = Date.now(),
  callId?: string,
): ToolCallPart | null {
  const part = [...parts]
    .reverse()
    .find(
      (p) =>
        p.type === "tool_call" &&
        (callId === undefined || p.id === callId) &&
        (p as ToolCallPart).name === name &&
        (p as ToolCallPart).result === undefined,
    ) as ToolCallPart | undefined;

  if (!part) return null;

  part.result = result;
  const notice =
    result && typeof result === "object"
      ? (result as Record<string, unknown>).attemptLimitReached
        ? (result as Record<string, unknown>).notice
        : undefined
      : undefined;
  if (typeof notice === "string" && notice.trim()) {
    part.status = "completed";
    part.error = undefined;
    part.notice = notice;
    part.updatedAt = now;
    return part;
  }

  const toolError = getToolResultError(result);
  if (toolError) {
    part.status = "error";
    part.error = toolError;
    part.notice = undefined;
  } else {
    part.status = "completed";
    part.error = undefined;
    part.notice = undefined;
  }
  part.updatedAt = now;

  return part;
}

export function markRunningToolCallPartsAsError(
  parts: Part[],
  errorMessage: string,
  now = Date.now(),
) {
  for (const part of parts) {
    if (part.type !== "tool_call" || part.status !== "running") continue;
    part.status = "error";
    (part as ToolCallPart).error = errorMessage;
    part.updatedAt = now;
  }
}

/** Only show coverage when a chapter read supplied it, including in restored chats. */
export function getChapterReadLabel(part: ToolCallPart) {
  if (part.name !== "read_chapter" || part.status !== "completed") return;
  const result = part.result as {
    title?: unknown;
    coverage?: { scope?: string; complete?: unknown };
  } | null;
  if (typeof result?.title !== "string" || typeof result.coverage?.complete !== "boolean") return;
  if (result.coverage.scope === "chapter_prefix")
    return { key: "toolLabels.chapterPrefix", title: result.title };
  return {
    key: result.coverage.complete ? "toolLabels.chapterComplete" : "toolLabels.chapterPartial",
    title: result.title,
  };
}

export function getBookSearchLabel(part: ToolCallPart) {
  if (part.name !== "search_book" || part.status !== "completed") return;
  const result = part.result as {
    totalMatches?: number;
    coverage?: { scope?: string; complete?: boolean; scanned?: number; total?: number };
  } | null;
  const progress = result?.coverage;
  if (!progress) return;
  if (progress.scope === "index") return { key: "toolLabels.searchIndexOnly", values: {} };
  if (progress.scope === "read_prefix" && typeof result?.totalMatches === "number") {
    return {
      key: progress.complete ? "toolLabels.searchReadPrefix" : "toolLabels.searchReadPrefixPartial",
      values: { matches: result.totalMatches },
    };
  }
  if (progress.scope !== "book" || typeof result?.totalMatches !== "number") return;
  return {
    key: progress.complete ? "toolLabels.searchFull" : "toolLabels.searchPartial",
    values: { matches: result.totalMatches, scanned: progress.scanned, total: progress.total },
  };
}

// Compatibility belongs to display only. Never turn a saved tool name into a live call.
const historicalLabels = new Map([
  ["ragSearch", "search_book"],
  ["ragToc", "get_toc"],
  ["getSurroundingContext", "read_passage"],
  ["fallbackChapterContext", "read_chapter"],
  ["getAnnotations", "get_annotations"],
  ["listBooks", "search_library"],
  ["getReadingStats", "get_reading_stats"],
  ["classifyBooks", "search_library"],
]);

export function getToolLabel(name: string) {
  if (name === "listBookGroups") return "toolLabels.manageBookGroups";
  return "toolLabels." + (historicalLabels.get(name) ?? name);
}
