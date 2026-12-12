import { resolveDesktopDataPath } from "@/lib/storage/desktop-library-root";
import { setFallbackContentProvider } from "@readany/core/ai";
import { registerEpubReader } from "@readany/core/book-content";
import { openFoliateDocument } from "@readany/core/book-content/foliate";
import type { Book } from "@readany/core/types";
import * as CFI from "foliate-js/epubcfi.js";
import { makeBook } from "foliate-js/view.js";
import { extractBookChapters } from "./book-extractor";

export function registerDesktopFallbackContentProvider(): void {
  registerEpubReader(async (book) => {
    const { readFile } = await import("@tauri-apps/plugin-fs");
    const path = await resolveDesktopDataPath(book.filePath);
    const bytes = await readFile(path);
    const epub = await makeBook(new File([bytes], "book.epub", { type: "application/epub+zip" }));
    return openFoliateDocument(epub, CFI);
  });
  setFallbackContentProvider({
    async getChapters(book: Book) {
      const filePath = await resolveDesktopDataPath(book.filePath);
      return extractBookChapters(filePath);
    },
  });
}
