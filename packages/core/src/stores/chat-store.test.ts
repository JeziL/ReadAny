import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  deleteThread: vi.fn(),
  getThreads: vi.fn(),
  insertMessage: vi.fn(),
  insertThread: vi.fn(),
  updateThreadTitle: vi.fn(),
}));

vi.mock("../db/database", () => dbMocks);

const { getChatDraftKey, getChatStreamingKey, useChatStore } = await import("./chat-store");

function resetChatStore() {
  useChatStore.setState({
    threads: [],
    generalActiveThreadId: null,
    bookActiveThreadIds: {},
    drafts: {},
    draftQuotes: {},
    resumeOnEntry: {},
    isStreaming: false,
    streamingContent: "",
    streamingSessions: {},
    toolCalls: [],
    reasoning: [],
    currentStep: "idle",
    initialized: false,
  });
}

describe("useChatStore streaming sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChatStore();
  });

  it("stores and updates a book-scoped streaming message", () => {
    const key = getChatStreamingKey("book-1");
    const message = {
      id: "msg-1",
      threadId: "thread-1",
      role: "assistant" as const,
      parts: [],
      createdAt: 100,
    };

    useChatStore.getState().startStreamingSession({
      key,
      threadId: "thread-1",
      bookId: "book-1",
      isStreaming: true,
      currentMessage: message,
      currentStep: "thinking",
      errorMessage: null,
      startedAt: 100,
      updatedAt: 100,
    });

    expect(useChatStore.getState().streamingSessions[key]?.currentMessage).toBe(message);
    expect(useChatStore.getState().isStreaming).toBe(true);

    const updatedMessage = {
      ...message,
      parts: [
        {
          id: "text-1",
          type: "text" as const,
          text: "hello",
          status: "running" as const,
          createdAt: 101,
        },
      ],
    };
    useChatStore.getState().updateStreamingSession(key, {
      currentMessage: updatedMessage,
      currentStep: "responding",
    });

    expect(useChatStore.getState().streamingSessions[key]?.currentMessage).toBe(updatedMessage);
    expect(useChatStore.getState().streamingSessions[key]?.currentStep).toBe("responding");

    useChatStore.getState().finishStreamingSession(key);

    expect(useChatStore.getState().streamingSessions[key]).toBeUndefined();
    expect(useChatStore.getState().isStreaming).toBe(false);
    expect(useChatStore.getState().currentStep).toBe("idle");
  });

  it("keeps global streaming true while another session is active", () => {
    const generalKey = getChatStreamingKey();
    const bookKey = getChatStreamingKey("book-1");
    const baseSession = {
      threadId: "thread-1",
      isStreaming: true,
      currentMessage: null,
      currentStep: "thinking" as const,
      startedAt: 100,
      updatedAt: 100,
    };

    useChatStore.getState().startStreamingSession({ ...baseSession, key: generalKey });
    useChatStore
      .getState()
      .startStreamingSession({ ...baseSession, key: bookKey, bookId: "book-1" });

    useChatStore.getState().finishStreamingSession(generalKey);

    expect(useChatStore.getState().isStreaming).toBe(true);
    expect(useChatStore.getState().streamingSessions[bookKey]).toBeDefined();
  });
});

describe("chat entry and drafts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChatStore();
  });
  it("starts a new conversation in each context without changing other books", () => {
    const store = useChatStore.getState();
    store.setGeneralActiveThread("general-old");
    store.setBookActiveThread("book-1", "book-old");
    store.setBookActiveThread("book-2", "other-book");
    store.beginChatEntry("book-1");
    expect(useChatStore.getState().getActiveThreadId("book-1")).toBeNull();
    expect(useChatStore.getState().getActiveThreadId("book-2")).toBe("other-book");
    store.beginChatEntry();
    expect(useChatStore.getState().generalActiveThreadId).toBeNull();
  });
  it("preserves a draft and the conversation it belongs to", () => {
    const store = useChatStore.getState();
    store.setBookActiveThread("book-1", "old-thread");
    const key = getChatDraftKey("book-1", "old-thread");
    store.setDraft(key, "unfinished question");
    store.beginChatEntry("book-1");
    expect(useChatStore.getState().getActiveThreadId("book-1")).toBe("old-thread");
    expect(useChatStore.getState().drafts[key]).toBe("unfinished question");
    store.setDraft(key, "");
    store.beginChatEntry("book-1");
    expect(useChatStore.getState().getActiveThreadId("book-1")).toBeNull();
  });
  it("preserves a conversation with an unsent attached quote", () => {
    const store = useChatStore.getState();
    store.setBookActiveThread("book-1", "thread-1");
    const key = getChatDraftKey("book-1", "thread-1");
    store.setDraftQuotes(key, [{ id: "quote-1", text: "selected passage" }]);
    store.beginChatEntry("book-1");
    expect(useChatStore.getState().getActiveThreadId("book-1")).toBe("thread-1");
    expect(useChatStore.getState().draftQuotes[key][0]?.text).toBe("selected passage");
    store.setDraftQuotes(key, []);
    expect(useChatStore.getState().draftQuotes[key]).toBeUndefined();
  });
  it("reopens an active stream without affecting the general assistant", () => {
    const store = useChatStore.getState();
    const key = getChatStreamingKey("book-1");
    store.setGeneralActiveThread("general-old");
    store.startStreamingSession({
      key,
      bookId: "book-1",
      threadId: "streaming-thread",
      isStreaming: true,
      currentMessage: null,
      currentStep: "thinking",
      startedAt: 1,
      updatedAt: 1,
    });
    store.beginChatEntry("book-1");
    expect(useChatStore.getState().getActiveThreadId("book-1")).toBe("streaming-thread");
    expect(useChatStore.getState().generalActiveThreadId).toBe("general-old");
  });
  it("reopens a response that finished while the user was away", () => {
    const store = useChatStore.getState();
    const key = getChatStreamingKey("book-1");
    store.setBookActiveThread("book-1", "thread-1");
    store.startStreamingSession({
      key,
      bookId: "book-1",
      threadId: "thread-1",
      isStreaming: true,
      currentMessage: null,
      currentStep: "thinking",
      startedAt: 1,
      updatedAt: 1,
    });
    store.leaveChat("book-1");
    store.finishStreamingSession(key);
    store.beginChatEntry("book-1");
    expect(useChatStore.getState().getActiveThreadId("book-1")).toBe("thread-1");
    store.beginChatEntry("book-1");
    expect(useChatStore.getState().getActiveThreadId("book-1")).toBeNull();
  });
});
