/**
 * Reading Context Service
 *
 * Tracks user's current reading state including:
 * - Current chapter and position
 * - Text selection
 * - Recent highlights
 * - Reading progress
 *
 * Provides real-time context for AI tools.
 */
import { useEffect, useState } from "react";
import { getHighlights } from "../db/database";
import { getPlatformService } from "../services/platform";
import type { ReadingContext } from "../types/chat";

type ReadingContextListener = (context: ReadingContext | null) => void;

const STORE_DIR = "readany-store";
const SNAPSHOT_FILE = "reader-context.json";

class ReadingContextService {
  private readonly contexts = new Map<string, ReadingContext>();
  private activeKey?: string;

  private key(bookId: string, sessionId?: string) {
    return JSON.stringify([bookId, sessionId]);
  }

  private get context() {
    return this.activeKey ? (this.contexts.get(this.activeKey) ?? null) : null;
  }

  private set context(value: ReadingContext | null) {
    this.activeKey = value ? this.key(value.bookId, value.readerSessionId) : undefined;
    if (value && this.activeKey) this.contexts.set(this.activeKey, value);
  }
  private listeners: Set<ReadingContextListener> = new Set();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotWriteQueue: Promise<void> = Promise.resolve();

  subscribe(listener: ReadingContextListener): () => void {
    this.listeners.add(listener);
    listener(this.context);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    for (const listener of this.listeners) listener(this.context);
  }

  private debouncedNotify() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.notify();
      this.debounceTimer = null;
    }, 50);
  }

  private scheduleSnapshotWrite(): void {
    const snapshot = this.context;
    this.snapshotWriteQueue = this.snapshotWriteQueue.then(
      () => this.writeSnapshot(snapshot),
      () => this.writeSnapshot(snapshot),
    );
  }

  async flushSnapshot(): Promise<void> {
    await this.snapshotWriteQueue;
  }

  private async writeSnapshot(snapshot: ReadingContext | null): Promise<void> {
    try {
      const platform = getPlatformService();
      const dataDir = await platform.getDataDir();
      const dir = await platform.joinPath(dataDir, STORE_DIR);
      await platform.mkdir(dir);
      const filePath = await platform.joinPath(dir, SNAPSHOT_FILE);
      if (!snapshot) {
        if (await platform.exists(filePath)) {
          await platform.deleteFile(filePath);
        }
        return;
      }
      const { readerSessionId, revision, fileHash, ...projection } = snapshot;
      await platform.writeTextFile(filePath, JSON.stringify(projection));
    } catch (error) {
      console.warn("[ReadingContext] Failed to persist context snapshot:", error);
    }
  }

  getContext(bookId?: string, sessionId?: string): ReadingContext | null {
    if (!bookId) return this.context;
    if (sessionId !== undefined) return this.contexts.get(this.key(bookId, sessionId)) ?? null;
    const matches = [...this.contexts.values()].filter((item) => item.bookId === bookId);
    return matches.length === 1 ? matches[0] : null;
  }

  async updateContext(partial: Partial<ReadingContext>): Promise<void> {
    const { bookId } = partial;
    if (!bookId) return this.clearContext();
    const key = this.key(bookId, partial.readerSessionId);
    const existing = this.contexts.get(key);
    if (partial.revision !== undefined && existing && partial.revision <= (existing.revision ?? 0))
      return;
    const previous =
      "fileHash" in partial && partial.fileHash !== existing?.fileHash ? undefined : existing;
    const moved =
      (partial.currentPosition && previous?.currentPosition.cfi !== partial.currentPosition.cfi) ||
      (partial.currentChapter && previous?.currentChapter.index !== partial.currentChapter.index);
    const context: ReadingContext = {
      bookTitle: "",
      currentChapter: { index: -1, title: "", href: "" },
      currentPosition: { cfi: "", percentage: 0 },
      surroundingText: "",
      recentHighlights: [],
      operationType: "reading",
      ...previous,
      ...(moved
        ? { selection: undefined, surroundingText: "", operationType: "reading" as const }
        : {}),
      ...partial,
      revision: partial.revision ?? (existing?.revision ?? 0) + 1,
      bookId,
      timestamp: Date.now(),
    };
    // Publish the new location synchronously. A late DB response must never
    // change which reader is active or replace its current position.
    this.context = context;
    this.debouncedNotify();
    this.scheduleSnapshotWrite();
    if (!previous) {
      const highlights = await getHighlights(bookId).catch(() => []);
      const latest = this.contexts.get(key);
      if (!latest || latest.recentHighlights !== context.recentHighlights) return;
      const recentHighlights = highlights
        .slice(0, 5)
        .map(({ text, cfi, note }) => ({ text, cfi, note }));
      this.contexts.set(key, { ...latest, recentHighlights });
      if (this.activeKey === key) {
        this.debouncedNotify();
        this.scheduleSnapshotWrite();
      }
    }
  }

  updateSelection(
    selection: ReadingContext["selection"],
    bookId?: string,
    sessionId?: string,
  ): void {
    const context = this.getContext(bookId, sessionId);
    if (!context) return;
    void this.updateContext({
      bookId: context.bookId,
      readerSessionId: context.readerSessionId,
      selection,
      operationType: selection ? "selecting" : "reading",
    });
  }

  clearSelection(bookId?: string, sessionId?: string): void {
    if (this.getContext(bookId, sessionId)?.selection)
      this.updateSelection(undefined, bookId, sessionId);
  }

  updatePosition(position: Partial<ReadingContext["currentPosition"]>): void {
    if (!this.context) return;

    this.context = {
      ...this.context,
      currentPosition: {
        ...this.context.currentPosition,
        ...position,
      },
      timestamp: Date.now(),
    };

    this.debouncedNotify();
    this.scheduleSnapshotWrite();
  }

  updateChapter(chapter: Partial<ReadingContext["currentChapter"]>): void {
    if (!this.context) return;

    this.context = {
      ...this.context,
      currentChapter: {
        ...this.context.currentChapter,
        ...chapter,
      },
      timestamp: Date.now(),
    };

    this.debouncedNotify();
    this.scheduleSnapshotWrite();
  }

  setOperationType(type: ReadingContext["operationType"]): void {
    if (!this.context) return;

    this.context = {
      ...this.context,
      operationType: type,
      timestamp: Date.now(),
    };

    this.debouncedNotify();
    this.scheduleSnapshotWrite();
  }

  clearContext(bookId?: string, sessionId?: string): void {
    if (bookId) {
      for (const [key, value] of this.contexts) {
        if (
          value.bookId === bookId &&
          (sessionId === undefined || value.readerSessionId === sessionId)
        )
          this.contexts.delete(key);
      }
      if (this.context) {
        this.notify();
        return;
      }
    } else this.contexts.clear();
    this.context = [...this.contexts.values()].sort((a, b) => b.timestamp - a.timestamp)[0] ?? null;
    this.notify();
    this.scheduleSnapshotWrite();
  }
}

export const readingContextService = new ReadingContextService();

export function useReadingContext(bookId?: string, sessionId?: string): ReadingContext | null {
  const [context, setContext] = useState<ReadingContext | null>(() =>
    readingContextService.getContext(bookId, sessionId),
  );

  useEffect(
    () =>
      readingContextService.subscribe(() =>
        setContext(readingContextService.getContext(bookId, sessionId)),
      ),
    [bookId, sessionId],
  );
  if (
    (bookId && context?.bookId !== bookId) ||
    (sessionId && context?.readerSessionId !== sessionId)
  )
    return null;

  return context;
}

export function getReadingContextSnapshot(
  bookId?: string,
  sessionId?: string,
): ReadingContext | null {
  const context = readingContextService.getContext(bookId, sessionId);
  if (!context) return null;
  return {
    ...context,
    currentChapter: { ...context.currentChapter },
    currentPosition: { ...context.currentPosition },
    selection: context.selection && { ...context.selection },
    recentHighlights: context.recentHighlights.map((h) => ({ ...h })),
  };
}
