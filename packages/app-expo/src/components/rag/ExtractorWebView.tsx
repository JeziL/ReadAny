import { type Chapter, ContentError, type Segment } from "@readany/core/book-content";
import type {
  ReadBoundary,
  TextSearchPage,
  TextSearchRequest,
} from "@readany/core/book-content/search";
import type { ChapterData } from "@readany/core/rag";
import { Asset } from "expo-asset";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";

const READER_HTML_ASSET = Asset.fromModule(require("../../../assets/reader/reader.html"));
const EXTRACTION_TIMEOUT_MS = 45_000;

const EXTRACTOR_EXTENSIONS_BY_MIME: Record<string, string> = {
  "application/epub+zip": "epub",
  "application/pdf": "pdf",
  "application/x-mobipocket-ebook": "mobi",
  "application/vnd.amazon.ebook": "azw3",
  "application/vnd.comicbook+zip": "cbz",
  "application/x-fictionbook+xml": "fb2",
  "application/x-zip-compressed-fb2": "fbz",
  "text/plain": "txt",
};

function getExtractorFileName(mimeType: string) {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() || "application/epub+zip";
  return `book.${EXTRACTOR_EXTENSIONS_BY_MIME[normalized] || "epub"}`;
}

function isPDFMimeType(mimeType: string) {
  return mimeType.split(";")[0]?.trim().toLowerCase() === "application/pdf";
}

type ContentResult = Chapter[] | Segment[] | TextSearchPage;

interface ContentRequest {
  search?: TextSearchRequest;
  readThrough?: ReadBoundary;
  documentId: string;
  chapterId?: string;
  base64?: string;
}

export interface ExtractorRef {
  readContent: (request: ContentRequest, signal?: AbortSignal) => Promise<ContentResult>;
  extractChapters: (base64BookData: string, mimeType?: string) => Promise<ChapterData[]>;
}

interface PendingExtraction {
  resolve: (chapters: ChapterData[]) => void;
  reject: (err: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

export const ExtractorWebView = forwardRef<ExtractorRef>((_, ref) => {
  const webViewRef = useRef<WebView>(null);
  const [htmlUri, setHtmlUri] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  // Pending extraction requests
  const nextRequest = useRef(0);
  const contentRequests = useRef(
    new Map<
      number,
      {
        settle: (data: ContentResult, error?: string) => void;
        send: () => void;
      }
    >(),
  );
  const pendingRequests = useRef<PendingExtraction[]>([]);

  useEffect(() => {
    return () => {
      for (const pending of contentRequests.current.values()) pending.settle([], "DOCUMENT_CLOSED");
      for (const pending of pendingRequests.current) {
        clearTimeout(pending.timeoutId);
        pending.reject(new Error("Extractor WebView unmounted"));
      }
      pendingRequests.current = [];
    };
  }, []);

  useEffect(() => {
    const loadAsset = async () => {
      try {
        const asset = READER_HTML_ASSET;
        await asset.downloadAsync();
        const uri = asset.localUri || asset.uri;
        setHtmlUri(uri);
      } catch (err) {
        console.error("[ExtractorWebView] Failed to load HTML asset:", err);
      }
    };
    loadAsset();
  }, []);

  // biome-ignore lint/suspicious/noExplicitAny: Required for React Native WebView events
  const handleMessage = useCallback((event: any) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === "ready") {
        setReady(true);
      } else if (msg.type === "bookContent") {
        contentRequests.current.get(msg.requestId)?.settle(msg.data, msg.error);
      } else if (msg.type === "loaded") {
        // Trigger extraction once the book is fully loaded
        webViewRef.current?.injectJavaScript(`
          if (window.handleExtractChapters) {
             window.handleExtractChapters();
          } else {
             window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'chaptersExtracted', error: 'Extraction not supported' }));
          }
          true;
        `);
      } else if (msg.type === "chaptersExtracted") {
        const pending = pendingRequests.current.shift();
        if (!pending) return;

        clearTimeout(pending.timeoutId);
        if (msg.error) {
          pending.reject(new Error(msg.error));
        } else if (msg.chapters) {
          pending.resolve(msg.chapters);
        }
      } else if (msg.type === "debug") {
        console.log("[ExtractorWebView]", msg.message);
      } else if (msg.type === "error") {
        console.error("[ExtractorWebView] WebView error:", msg.message);
        const pending = pendingRequests.current.shift();
        if (pending) {
          clearTimeout(pending.timeoutId);
          pending.reject(new Error(msg.message));
        }
      }
    } catch (err) {
      console.warn("[ExtractorWebView] Failed to parse message:", err);
    }
  }, []);

  useEffect(() => {
    if (ready) for (const request of contentRequests.current.values()) request.send();
  }, [ready]);

  useImperativeHandle(ref, () => ({
    readContent: (request, signal) =>
      new Promise<ContentResult>((resolve, reject) => {
        const requestId = ++nextRequest.current;
        function cancel(code: string) {
          if (request.search && ready) {
            webViewRef.current?.injectJavaScript(
              `window.postMessage(JSON.stringify({type:"cancelBookSearch",requestId:${requestId}}),"*"); true;`,
            );
          }
          contentRequests.current.get(requestId)?.settle([], code);
        }
        const abort = () => cancel("CANCELLED");
        const timer = setTimeout(() => cancel("TIMEOUT"), EXTRACTION_TIMEOUT_MS);
        const send = () => {
          const data = JSON.stringify({
            type: "readBookContent",
            fileName: "book.epub",
            requestId,
            ...request,
          });
          webViewRef.current?.injectJavaScript(
            `window.postMessage(${JSON.stringify(data)}, "*"); true;`,
          );
        };
        contentRequests.current.set(requestId, {
          send,
          settle(data, error) {
            signal?.removeEventListener("abort", abort);
            clearTimeout(timer);
            contentRequests.current.delete(requestId);
            if (error) reject(new ContentError(error, error === "TIMEOUT"));
            else resolve(data);
          },
        });
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort);
        if (ready) send();
      }),
    extractChapters: (base64BookData: string, mimeType = "application/epub+zip") => {
      return new Promise<ChapterData[]>((resolve, reject) => {
        if (!ready || !webViewRef.current) {
          return reject(new Error("Extractor WebView not ready"));
        }

        const timeoutId = setTimeout(() => {
          const index = pendingRequests.current.findIndex((pending) => pending.reject === reject);
          if (index >= 0) pendingRequests.current.splice(index, 1);
          reject(new Error("Timed out extracting book content"));
        }, EXTRACTION_TIMEOUT_MS);

        pendingRequests.current.push({ resolve, reject, timeoutId });

        // Command the webview to open the book first.
        // It will reply with "loaded" when it finishes rendering.
        const cmd = {
          type: isPDFMimeType(mimeType) ? "extractBookChapters" : "openBook",
          base64: base64BookData,
          mimeType,
          fileName: getExtractorFileName(mimeType),
        };

        webViewRef.current.injectJavaScript(`
          window.postMessage(${JSON.stringify(JSON.stringify(cmd))}, "*");
          true;
        `);
      });
    },
  }));

  if (!htmlUri) return null;

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <WebView
        ref={webViewRef}
        source={{ uri: htmlUri }}
        style={{ width: 0, height: 0, opacity: 0 }}
        originWhitelist={["*"]}
        javaScriptEnabled
        domStorageEnabled
        allowFileAccess
        allowFileAccessFromFileURLs
        allowUniversalAccessFromFileURLs
        onMessage={handleMessage}
      />
    </View>
  );
});
