import type { Book, Citation, CitationPart, ReadingContext } from "../types";

/** Only local, observed locations can become jump targets. IDs live for one turn. */
export class ReadingSources {
  constructor(private readonly fileHash?: string) {}

  addSnapshot(snapshot: ReadingContext) {
    const { bookId, currentChapter, selection, currentPosition, surroundingText } = snapshot;
    const register = (id: string, text?: string, cfi?: string) => {
      if (!text?.trim() || !cfi || !/^(epubcfi\(.+\)|page:[1-9]\d*)$/.test(cfi)) return;
      this.sources.set(id, {
        id,
        bookId,
        fileHash: this.fileHash,
        chapterTitle: currentChapter.title,
        chapterIndex: currentChapter.index,
        text: text.slice(0, 200),
        cfi,
      });
      return id;
    };
    return {
      visibleSourceId: register("current", surroundingText, currentPosition.cfi),
      selectionSourceId: register("selection", selection?.text, selection?.cfi),
    };
  }

  private nextId = 0;
  private sources = new Map<string, Citation>();
  private used = new Map<string, number>();

  add(bookId: string, chapterTitle: string, chapterIndex: number, text: string, cfi?: string) {
    if (!cfi || !text.trim()) return undefined;
    const id = `s${++this.nextId}`;
    this.sources.set(id, {
      id,
      bookId,
      fileHash: this.fileHash,
      chapterTitle,
      chapterIndex,
      text: text.slice(0, 200),
      cfi,
    });
    return id;
  }

  private carry = "";

  push(chunk: string, flush = false) {
    let text = this.carry + chunk;
    this.carry = "";
    if (!flush) {
      const partial = text.match(/(?:\[|\[\[[a-z0-9]{0,20}\]?)$/);
      if (partial) {
        this.carry = partial[0];
        text = text.slice(0, -partial[0].length);
      }
    }
    return this.resolve(text);
  }

  resolve(content: string) {
    const citations: (Citation & { citationIndex: number })[] = [];
    const text = content.replace(/\[\[(s\d+|current|selection)\]\]/g, (_marker, id: string) => {
      const source = this.sources.get(id);
      if (!source) return "";
      let citationIndex = this.used.get(id);
      if (!citationIndex) {
        citationIndex = this.used.size + 1;
        this.used.set(id, citationIndex);
        citations.push({ ...source, citationIndex });
      }
      return `[${citationIndex}]`;
    });
    return { text, citations };
  }
}

export function canOpenCitation(book: Book | undefined | null, citation: CitationPart) {
  return Boolean(
    book &&
      !book.deletedAt &&
      book.id === citation.bookId &&
      (book.format === "pdf" || !citation.cfi?.startsWith("page:")) &&
      (!citation.fileHash || citation.fileHash === book.fileHash) &&
      /^(epubcfi\(.+\)|page:[1-9]\d*)$/.test(citation.cfi?.trim()),
  );
}
