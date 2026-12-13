import { resolveMobileBookPath } from "@/lib/rag/auto-vectorize-book";
import { setExtractorRef } from "@/lib/rag/auto-vectorize-service";
import { setFallbackContentProvider } from "@readany/core/ai";
import {
  type Chapter,
  ContentError,
  type Segment,
  registerEpubReader,
} from "@readany/core/book-content";
import type {
  ReadBoundary,
  TextSearchPage,
  TextSearchRequest,
} from "@readany/core/book-content/search";
import type { Book } from "@readany/core/types";
import { File } from "expo-file-system";
import {
  type ReactNode,
  type RefObject,
  createContext,
  useContext,
  useEffect,
  useRef,
} from "react";
import { type ExtractorRef, ExtractorWebView } from "./ExtractorWebView";

const ExtractorContext = createContext<RefObject<ExtractorRef | null> | null>(null);

export function useBookExtractor() {
  const ref = useContext(ExtractorContext);
  if (!ref) throw new Error("BookContentProvider missing");
  return ref;
}

async function localFile(book: Book) {
  const path = await resolveMobileBookPath(book.filePath);
  if (/^https?:/i.test(path)) throw new ContentError("FILE_UNAVAILABLE");
  const file = new File(path);
  if (!file.exists) throw new ContentError("FILE_UNAVAILABLE");
  return file;
}

const mimeTypes: Record<string, string> = {
  pdf: "application/pdf",
  mobi: "application/x-mobipocket-ebook",
  azw: "application/vnd.amazon.ebook",
  azw3: "application/vnd.amazon.ebook",
  cbz: "application/vnd.comicbook+zip",
  fb2: "application/x-fictionbook+xml",
  fbz: "application/x-zip-compressed-fb2",
  txt: "text/plain",
};

export function BookContentProvider({ children }: { children: ReactNode }) {
  const ref = useRef<ExtractorRef>(null);
  useEffect(() => {
    function extractor() {
      if (!ref.current) throw new ContentError("PROVIDER_NOT_READY", true);
      return ref.current;
    }
    // Keep the vectorizer bound to the latest imperative handle as the WebView becomes ready.
    setExtractorRef({ extractChapters: (...args) => extractor().extractChapters(...args) });
    setFallbackContentProvider({
      async getChapters(book) {
        const file = await localFile(book);
        return extractor().extractChapters(await file.base64(), mimeTypes[book.format]);
      },
    });
    // Only one EPUB is retained by the WebView. Serialize document switches,
    // and reopen on eviction without sending the book on each range read.
    let activeId: string | undefined;
    let queue = Promise.resolve();
    const unregister = registerEpubReader(async (book, turnSignal) => {
      const file = await localFile(book);
      const documentId = JSON.stringify([book.id, book.fileHash, file.size, file.modificationTime]);
      function request(
        options: { chapterId?: string; search?: TextSearchRequest; readThrough?: ReadBoundary },
        signal = turnSignal,
      ) {
        const result = queue.then(async () => {
          if (signal?.aborted) throw new ContentError("CANCELLED");
          if (!file.exists || JSON.stringify([book.id, book.fileHash, file.size, file.modificationTime]) !== documentId)
            throw new ContentError("FILE_UNAVAILABLE");
          const base64 = activeId === documentId ? undefined : await file.base64();
          try {
            const data = await extractor().readContent({ documentId, ...options, base64 }, signal);
            activeId = documentId;
            return data;
          } catch (error) {
            activeId = undefined;
            throw error;
          }
        });
        queue = result.then(
          () => {},
          () => {},
        );
        return result;
      }
      return {
        chapters: (await request({})) as Chapter[],
        read: (chapterId) => request({ chapterId }) as Promise<Segment[]>,
        chaptersThrough: (readThrough) => request({ readThrough }) as Promise<Chapter[]>,
        readThrough: (chapterId, readThrough) =>
          request({ chapterId, readThrough }) as Promise<Segment[]>,
        searchPrefix: (search, readThrough, signal) =>
          request({ search, readThrough }, signal) as Promise<TextSearchPage>,
        search: (search, signal) => request({ search }, signal) as Promise<TextSearchPage>,
      };
    });
    return () => {
      unregister();
      setExtractorRef(null);
      setFallbackContentProvider(null);
    };
  }, []);
  return (
    <ExtractorContext.Provider value={ref}>
      {children}
      <ExtractorWebView ref={ref} />
    </ExtractorContext.Provider>
  );
}
