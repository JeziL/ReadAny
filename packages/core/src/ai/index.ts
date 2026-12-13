export {
  createChatModel,
  createChatModelFromEndpoint,
  resolveActiveEndpoint,
  setStreamingFetch,
} from "./llm-provider";
export type { LLMOptions } from "./llm-provider";

export { StreamingChat, createMessageId, createThreadId } from "./streaming";
export type { StreamingOptions } from "./streaming";
export { getAIEndpointRequestPreview, testAIEndpoint } from "./test-endpoint";
export type { EndpointTestResult } from "./test-endpoint";

export { BUILTIN_EMBEDDING_MODELS } from "./builtin-embedding-models";
export type { BuiltinEmbeddingModel } from "./builtin-embedding-models";

export {
  loadEmbeddingPipeline,
  generateLocalEmbeddings,
  disposeEmbeddingPipeline,
  setEmbeddingWorkerFactory,
} from "./local-embedding-service";

export { readingContextService, getReadingContextSnapshot } from "./reading-context-service";
export {
  fallbackContentService,
  setFallbackContentProvider,
  type FallbackChapter,
  type FallbackContentProvider,
  type FallbackTextSegment,
} from "./fallback-content-service";
