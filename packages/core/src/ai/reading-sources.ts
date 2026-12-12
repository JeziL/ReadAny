import type { Citation } from "../types";

/** Only local, observed locations can become jump targets. IDs live for one turn. */
export class ReadingSources {
  private sources = new Map<string, Citation>();
  private used = new Map<string, number>();

  add(bookId: string, chapterTitle: string, chapterIndex: number, text: string, cfi?: string) {
    if (!cfi || !text.trim()) return undefined;
    const id = `s${this.sources.size + 1}`;
    this.sources.set(id, { id, bookId, chapterTitle, chapterIndex, text: text.slice(0, 200), cfi });
    return id;
  }

  resolve(content: string) {
    const citations: (Citation & { citationIndex: number })[] = [];
    const text = content.replace(/\[\[(s\d+)\]\]/g, (_marker, id: string) => {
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
