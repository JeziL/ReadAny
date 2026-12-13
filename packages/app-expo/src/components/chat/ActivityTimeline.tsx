import { BrainIcon, ChevronDownIcon, WrenchIcon } from "@/components/ui/Icon";
import { fontSize as fs, radius, useColors, withOpacity } from "@/styles/theme";
import type { ThemeColors } from "@/styles/theme";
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
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";

interface Props {
  parts: AssistantActivityPart[];
  isStreaming?: boolean;
  currentStep?: "thinking" | "tool_calling" | "responding" | "idle";
}

function useToolLabel(part: ToolCallPart) {
  const { t } = useTranslation();
  const chapter = getChapterReadLabel(part);
  const search = getBookSearchLabel(part);
  return search
    ? t(search.key, search.values)
    : chapter
      ? t(chapter.key, { title: chapter.title })
      : t(getToolLabel(part.name), { defaultValue: part.name });
}

function ToolEntry({
  part,
  detailed,
  colors,
}: { part: ToolCallPart; detailed: boolean; colors: ThemeColors }) {
  const { t } = useTranslation();
  const label = useToolLabel(part);
  const s = makeStyles(colors);
  const failed = part.status === "error" || Boolean(part.error);
  const active = part.status === "running" || part.status === "pending";
  return (
    <View style={s.entry}>
      <View style={s.entryHeading}>
        {active ? (
          <ActivityIndicator size="small" color={colors.primary} />
        ) : (
          <WrenchIcon size={13} color={failed ? colors.destructive : colors.mutedForeground} />
        )}
        <Text style={[s.entryTitle, failed && { color: colors.destructive }]}>{label}</Text>
        {failed && <Text style={s.errorText}>{t("streaming.toolFailed", "调用失败")}</Text>}
      </View>
      {!detailed && part.args?.query != null && (
        <Text style={s.previewText} numberOfLines={2}>
          {String(part.args.query)}
        </Text>
      )}
      {part.notice ? <Text style={s.previewText}>{part.notice}</Text> : null}
      {detailed && part.reasoning ? (
        <Text selectable style={s.detailText}>
          {part.reasoning}
        </Text>
      ) : null}
      {detailed && Object.keys(part.args ?? {}).length > 0 && (
        <View style={s.detailBlock}>
          <Text style={s.detailLabel}>{t("common.params", "参数")}</Text>
          <Text selectable style={s.detailText}>
            {formatActivityValue(part.args)}
          </Text>
        </View>
      )}
      {detailed && part.result !== undefined && (
        <View style={s.detailBlock}>
          <Text style={s.detailLabel}>{t("common.result", "结果")}</Text>
          <Text selectable style={s.detailText}>
            {formatActivityValue(part.result)}
          </Text>
        </View>
      )}
      {part.error ? (
        <Text selectable={detailed} style={s.errorText}>
          {part.error}
        </Text>
      ) : null}
    </View>
  );
}

export function ActivityTimeline({ parts, isStreaming, currentStep }: Props) {
  const { t } = useTranslation();
  const colors = useColors();
  const s = makeStyles(colors);
  const [expanded, setExpanded] = useState(false);
  const scrollRef = useRef<ScrollView>(null);
  const followingRef = useRef(true);
  const draggingRef = useRef(false);

  useEffect(() => {
    if (!isStreaming) setExpanded(false);
  }, [isStreaming]);

  if (!parts.length) return null;
  const title = isStreaming
    ? currentStep === "tool_calling"
      ? t("streaming.toolCalling", "调用工具中...")
      : currentStep === "responding"
        ? t("streaming.responding", "正在回复...")
        : t("streaming.thinking", "正在思考...")
    : t("streaming.activity", "思考与工具调用");

  const entries = parts.map((part) =>
    part.type === "tool_call" ? (
      <ToolEntry key={part.id} part={part} detailed={!isStreaming && expanded} colors={colors} />
    ) : part.text.trim() ? (
      <View key={part.id} style={s.entry}>
        <View style={s.entryHeading}>
          <BrainIcon size={13} color={colors.mutedForeground} />
          <Text style={s.entryTitle}>{t("streaming.reasoningDone", "思考过程")}</Text>
        </View>
        <Text selectable={!isStreaming} style={s.reasoningText}>
          {isStreaming ? part.text.slice(-2000) : part.text}
        </Text>
      </View>
    ) : null,
  );

  return (
    <View style={s.container}>
      <TouchableOpacity
        style={s.header}
        disabled={!!isStreaming}
        onPress={() => setExpanded((value) => !value)}
        accessibilityRole="button"
        accessibilityState={{ expanded: isStreaming || expanded, disabled: !!isStreaming }}
        activeOpacity={0.7}
      >
        <View style={s.headerLeft}>
          {isStreaming ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <BrainIcon size={14} color={colors.primary} />
          )}
          <Text style={s.headerText}>{title}</Text>
        </View>
        {!isStreaming && (
          <View style={expanded ? s.chevronOpen : undefined}>
            <ChevronDownIcon size={14} color={colors.mutedForeground} />
          </View>
        )}
      </TouchableOpacity>
      {isStreaming ? (
        <ScrollView
          ref={scrollRef}
          style={s.liveScroll}
          contentContainerStyle={s.entries}
          nestedScrollEnabled
          onContentSizeChange={() => {
            if (followingRef.current) scrollRef.current?.scrollToEnd({ animated: false });
          }}
          onScrollBeginDrag={() => {
            draggingRef.current = true;
          }}
          onScrollEndDrag={() => {
            draggingRef.current = false;
          }}
          onScroll={(event) => {
            if (!draggingRef.current) return;
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
            followingRef.current =
              contentSize.height - contentOffset.y - layoutMeasurement.height < 40;
          }}
          scrollEventThrottle={16}
        >
          {entries}
        </ScrollView>
      ) : expanded ? (
        <View style={s.entries}>{entries}</View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      marginVertical: 4,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: withOpacity(colors.muted, 0.35),
      overflow: "hidden",
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 10,
      paddingVertical: 8,
    },
    headerLeft: { flexDirection: "row", alignItems: "center", gap: 7, flex: 1 },
    headerText: { fontSize: fs.sm, fontWeight: "500", color: colors.foreground },
    chevronOpen: { transform: [{ rotate: "180deg" }] },
    liveScroll: { maxHeight: 120, borderTopWidth: 0.5, borderTopColor: colors.border },
    entries: { paddingHorizontal: 10, paddingVertical: 8, gap: 10 },
    entry: { gap: 4 },
    entryHeading: { flexDirection: "row", alignItems: "center", gap: 6 },
    entryTitle: {
      fontSize: fs.xs,
      fontWeight: "600",
      color: colors.mutedForeground,
      flexShrink: 1,
    },
    reasoningText: { fontSize: fs.sm, lineHeight: 20, color: colors.foreground },
    previewText: { fontSize: fs.xs, lineHeight: 17, color: colors.mutedForeground },
    detailBlock: { gap: 3, padding: 8, borderRadius: radius.sm, backgroundColor: colors.card },
    detailLabel: { fontSize: fs.xs, fontWeight: "600", color: colors.mutedForeground },
    detailText: { fontSize: fs.xs, lineHeight: 18, color: colors.foreground },
    errorText: { fontSize: fs.xs, color: colors.destructive },
  });
