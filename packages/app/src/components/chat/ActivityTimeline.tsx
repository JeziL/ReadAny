import {
  type AssistantActivityPart,
  formatActivityValue,
} from "@readany/core/ai/assistant-activity";
import {
  getBookSearchLabel,
  getChapterReadLabel,
  getToolLabel,
} from "@readany/core/ai/tool-call-state";
import type { ToolCallPart } from "@readany/core/types/message";
import { Brain, ChevronDown, Loader2, Wrench } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

interface Props {
  parts: AssistantActivityPart[];
  isStreaming?: boolean;
  currentStep?: "thinking" | "tool_calling" | "responding" | "idle";
}

function ToolEntry({ part, detailed }: { part: ToolCallPart; detailed: boolean }) {
  const { t } = useTranslation();
  const chapter = getChapterReadLabel(part);
  const search = getBookSearchLabel(part);
  const label = search
    ? t(search.key, search.values)
    : chapter
      ? t(chapter.key, { title: chapter.title })
      : t(getToolLabel(part.name), { defaultValue: part.name });
  const failed = part.status === "error" || Boolean(part.error);
  const active = part.status === "running" || part.status === "pending";
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {active ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
        ) : (
          <Wrench className="size-3.5 shrink-0" />
        )}
        <span className={failed ? "text-destructive" : undefined}>{label}</span>
        {failed && <span className="text-destructive">{t("streaming.toolFailed")}</span>}
      </div>
      {!detailed && part.args?.query != null && (
        <p className="line-clamp-2 text-xs text-muted-foreground">{String(part.args.query)}</p>
      )}
      {part.notice && (
        <p className="whitespace-pre-wrap text-xs text-amber-600 dark:text-amber-400">
          {part.notice}
        </p>
      )}
      {detailed && part.reasoning && (
        <p className="whitespace-pre-wrap break-words text-xs">{part.reasoning}</p>
      )}
      {detailed && Object.keys(part.args ?? {}).length > 0 && (
        <div className="rounded-md bg-background p-2">
          <p className="mb-1 text-xs font-medium text-muted-foreground">{t("common.params")}</p>
          <pre className="whitespace-pre-wrap break-all text-xs">
            {formatActivityValue(part.args)}
          </pre>
        </div>
      )}
      {detailed && part.result !== undefined && (
        <div className="rounded-md bg-background p-2">
          <p className="mb-1 text-xs font-medium text-muted-foreground">{t("common.result")}</p>
          <pre className="whitespace-pre-wrap break-all text-xs">
            {formatActivityValue(part.result)}
          </pre>
        </div>
      )}
      {part.error && (
        <p className="whitespace-pre-wrap break-words text-xs text-destructive">{part.error}</p>
      )}
    </div>
  );
}

export function ActivityTimeline({ parts, isStreaming, currentStep }: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const liveRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);

  useEffect(() => {
    if (!isStreaming) setExpanded(false);
  }, [isStreaming]);
  useLayoutEffect(() => {
    const el = liveRef.current;
    if (isStreaming && el && followingRef.current) el.scrollTop = el.scrollHeight;
  });

  if (!parts.length) return null;
  const title = isStreaming
    ? currentStep === "tool_calling"
      ? t("streaming.toolCalling")
      : currentStep === "responding"
        ? t("streaming.responding")
        : t("streaming.thinking")
    : t("streaming.activity");
  const entries = parts.map((part) =>
    part.type === "tool_call" ? (
      <ToolEntry key={part.id} part={part} detailed={!isStreaming && expanded} />
    ) : part.text.trim() ? (
      <div key={part.id} className="space-y-1">
        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Brain className="size-3.5 shrink-0" />
          {t("streaming.reasoningDone")}
        </div>
        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
          {isStreaming ? part.text.slice(-2000) : part.text}
        </p>
      </div>
    ) : null,
  );

  return (
    <div className="my-1 overflow-hidden rounded-lg border border-border bg-muted/30">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left disabled:cursor-default"
        disabled={!!isStreaming}
        aria-expanded={isStreaming || expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="flex items-center gap-2 text-sm font-medium">
          {isStreaming ? (
            <Loader2 className="size-4 animate-spin text-primary" />
          ) : (
            <Brain className="size-4 text-primary" />
          )}
          {title}
        </span>
        {!isStreaming && (
          <ChevronDown
            className={`size-4 text-muted-foreground transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        )}
      </button>
      {isStreaming ? (
        <div
          ref={liveRef}
          className="max-h-32 space-y-3 overflow-y-auto border-t border-border/50 px-3 py-2"
          onScroll={(event) => {
            const el = event.currentTarget;
            followingRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {entries}
        </div>
      ) : expanded ? (
        <div className="space-y-3 border-t border-border/50 px-3 py-2">{entries}</div>
      ) : null}
    </div>
  );
}
