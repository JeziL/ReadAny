import { type BookDocument, type Chapter, ContentError, type Segment } from "./index";
import { type ReadBoundary, type TextSearchRequest, scanText } from "./search";

interface TocItem {
  label?: string;
  href?: string;
  subitems?: TocItem[];
}

interface SpineItem {
  id: string;
  href?: string;
  cfi?: string;
  createDocument(): Promise<Document>;
}

interface Boundary {
  index: number;
  fragment?: string;
}

interface Entry extends Chapter {
  from: Boundary;
  until: Boundary;
}

function decode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Foliate resolves EPUB links against the package root and uses the resource
// path as section.id. Never fall back to the basename (it can be ambiguous).
function buildChapters(sections: SpineItem[], toc: TocItem[]): Entry[] {
  const spine = new Map(sections.map((s, i) => [decode(s.href || s.id), i]));
  const anchors: Array<{ title: string; href: string; path: string[]; from: Boundary }> = [];
  function visit(items: TocItem[], path: string[]) {
    for (const item of items) {
      const title = item.label?.trim() || "";
      if (item.href) {
        const [file, fragment] = item.href.split("#");
        const index = spine.get(decode(file));
        if (index !== undefined) {
          anchors.push({
            title: title || file,
            href: item.href,
            path,
            from: { index, fragment: fragment && decode(fragment) },
          });
        }
      }
      if (item.subitems) visit(item.subitems, title ? [...path, title] : path);
    }
  }
  visit(toc, []);
  anchors.sort((a, b) => a.from.index - b.from.index);
  // Cover front matter and books without navigation using physical sections.
  const prefix = sections.slice(0, anchors[0]?.from.index ?? sections.length).map((s, index) => ({
    from: { index },
    path: [],
    title: `Section ${index + 1}`,
    href: s.href || s.id,
  }));
  anchors.unshift(...prefix);
  return anchors.map((anchor, i) => {
    // A parent spans its descendants. Only the next sibling or ancestor ends it.
    let next = i + 1;
    while (next < anchors.length && anchors[next].path.length > anchor.path.length) next++;
    const until = anchors[next]?.from ?? { index: sections.length };
    const end = until.index - (until.fragment ? 0 : 1);
    return { ...anchor, id: `ch_${i + 1}`, start: anchor.from.index, end, until };
  });
}

const blocks = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "blockquote",
  "dd",
  "dt",
  "figcaption",
  "pre",
  "td",
  "th",
  "div",
  "br",
]);
const ignored = new Set(["script", "style", "noscript", "rt", "rp"]);

// Walk original nodes, not a cloned fragment. CFIs must still refer to the
// original spine document even for two chapters sharing a single XHTML file.
function readRange(
  doc: Document,
  from: string | undefined,
  until: string | undefined,
  toCfi: (range: Range) => string | undefined,
  visible?: Range,
  scan?: {
    anchors: Map<string, Entry>;
    chapter?: Entry;
    visit: (
      text: string,
      chapter: Entry | undefined,
      locate: () => string | undefined,
      beforePage: boolean,
    ) => void;
  },
): Segment[] {
  const body = doc.body ?? doc.getElementsByTagName("body")[0];
  if (!body) throw new ContentError("NO_TEXT_LAYER");
  const segments: Segment[] = [];
  let active = !from;
  let ended = false;
  let start: Text | undefined;
  let last: Text | undefined;
  let text = "";
  function flush() {
    if (start && last && text.trim()) {
      const first = start;
      const end = last;
      const locate = () => {
        if (!doc.createRange) return;
        const range = doc.createRange();
        range.setStart(first, 0);
        range.setEnd(end, visible?.endContainer === end ? visible.endOffset : end.length);
        return toCfi(range);
      };
      if (scan)
        scan.visit(
          text.trim(),
          scan.chapter,
          locate,
          !visible || visible.comparePoint(end, end.length) < 0,
        );
      else segments.push({ text: text.trim(), cfi: locate() });
    }
    start = undefined;
    last = undefined;
    text = "";
  }
  function walk(element: Element) {
    const id = element.getAttribute("id") || element.getAttribute("name");
    if (id && scan?.anchors.has(id)) {
      flush();
      scan.chapter = scan.anchors.get(id);
    }
    if (until && id === until) {
      ended = true;
      return;
    }
    if (from && id === from) active = true;
    const tag = element.localName.toLowerCase();
    if (ignored.has(tag) || element.hasAttribute("hidden")) return;
    const block = blocks.has(tag);
    if (block) flush();
    for (let node = element.firstChild; node && !ended; node = node.nextSibling) {
      // Stop before collecting text, generating CFIs or counting matches.
      if (visible && visible.comparePoint(node, 0) > 0) {
        ended = true;
        break;
      }
      if (node.nodeType === 1) walk(node as Element);
      else if (active && (node.nodeType === 3 || node.nodeType === 4)) {
        if (visible?.endContainer === node) {
          ended = true;
          if (!visible.endOffset) break;
        }
        start ??= node as Text;
        last = node as Text;
        text +=
          visible?.endContainer === node
            ? (node.nodeValue ?? "").slice(0, visible.endOffset)
            : (node.nodeValue ?? "");
      }
    }
    if (block) flush();
  }
  walk(body);
  if (!active || (until && !ended)) throw new ContentError("MISSING_ANCHOR");
  flush();
  return segments;
}

/** Shared between desktop and the Expo WebView. Listing chapters never opens a section. */
export function openFoliateDocument(
  book: {
    sections?: SpineItem[];
    toc?: TocItem[];
    resolveCFI?(value: string): { index: number; anchor: (doc: Document) => Range };
  },
  cfi: { fromRange(range: Range): string; joinIndir(base: string, local: string): string },
): BookDocument {
  const sections = book.sections ?? [];
  const entries = buildChapters(sections, book.toc ?? []);
  function toCfi(section: SpineItem) {
    return (range: Range) => {
      try {
        if (section.cfi) return cfi.joinIndir(section.cfi, cfi.fromRange(range));
      } catch {
        // Text remains useful without a precise jump target.
      }
    };
  }
  function verifySection(through: ReadBoundary) {
    const base = sections[through.sectionIndex]?.cfi;
    if (
      !Number.isSafeInteger(through.sectionIndex) ||
      !base ||
      !through.cfi.startsWith(`${base.slice(0, -1)}!`)
    )
      throw new ContentError("NO_CURRENT_LOCATION");
  }

  function visibleRange(doc: Document, through: ReadBoundary) {
    const resolved = book.resolveCFI?.(through.cfi);
    if (!resolved || resolved.index !== through.sectionIndex)
      throw new ContentError("NO_CURRENT_LOCATION");
    const visible = resolved.anchor(doc);
    // A bad anchor may resolve to the entire body. Verify both the round trip
    // and the actual page captured at send time before exposing text or titles.
    if (
      !visible ||
      toCfi(sections[through.sectionIndex])(visible) !== through.cfi ||
      !through.visibleText ||
      visible.toString().trim().slice(0, 2000) !== through.visibleText
    )
      throw new ContentError("UNVERIFIED_POSITION");
    return visible;
  }

  // The spine, not the TOC, owns the text. Parent ranges overlap children,
  // and a missing navigation anchor must never discard a readable resource.
  function scan(request: TextSearchRequest, signal?: AbortSignal, through?: ReadBoundary) {
    const size = through ? through.sectionIndex + 1 : sections.length;
    if (through) verifySection(through);
    const starts = new Map<number, Entry[]>();
    for (const entry of entries) {
      const group = starts.get(entry.start) ?? [];
      group.push(entry);
      starts.set(entry.start, group);
    }
    let current: Entry | undefined;
    const locations = sections.slice(0, size).map((_, index) => {
      const anchors = new Map<string, Entry>();
      const here = starts.get(index) ?? [];
      for (const entry of here) {
        if (entry.from.fragment) anchors.set(entry.from.fragment, entry);
        else current = entry;
      }
      const location = { chapter: current, anchors };
      current = here[here.length - 1] ?? current;
      return location;
    });
    return scanText(
      request,
      size,
      async (index, visit) => {
        const section = sections[index];
        const doc = await section.createDocument();
        const visible = index === through?.sectionIndex ? visibleRange(doc, through) : undefined;
        const { chapter, anchors } = locations[index];
        // If the first boundary is broken, don't attribute its text to the
        // previous chapter. A later valid boundary restores the real title.
        const first = anchors.keys().next().value;
        const missing =
          first &&
          !doc.getElementById(first) &&
          !Array.from(doc.getElementsByTagName("a")).some((a) => a.getAttribute("name") === first);
        readRange(doc, undefined, undefined, toCfi(section), visible, {
          anchors,
          chapter: missing ? undefined : chapter,
          visit(text, chapter, locate, beforePage) {
            visit(text, () => ({
              position: through ? (beforePage ? "before_page" : "overlaps_page") : undefined,
              chapterId: chapter?.id,
              title: chapter?.title ?? `Section ${index + 1}`,
              sectionIndex: index,
              cfi: locate(),
            }));
          },
        });
      },
      signal,
    );
  }
  function metadata({ id, title, href, path, start, end }: Entry): Chapter {
    return { id, title, href, path, start, end };
  }

  // Several chapters can start in the same XHTML resource. Compare their
  // actual anchors to the page end before exposing even their names or count.
  async function prefix(through: ReadBoundary) {
    verifySection(through);
    const doc = await sections[through.sectionIndex].createDocument();
    const visible = visibleRange(doc, through);
    const allowed = entries.filter((entry) => {
      if (entry.start !== through.sectionIndex) return entry.start < through.sectionIndex;
      const id = entry.from.fragment;
      if (!id) return true;
      const anchor =
        doc.getElementById(id) ??
        Array.from(doc.getElementsByTagName("a")).find((a) => a.getAttribute("name") === id);
      return anchor && visible.comparePoint(anchor, 0) <= 0;
    });
    return { doc, visible, allowed };
  }

  async function read(chapterId: string, through?: ReadBoundary) {
    const bound = through && (await prefix(through));
    const entry = (bound?.allowed ?? entries).find((e) => e.id === chapterId);
    if (!entry) throw new ContentError("CHAPTER_NOT_FOUND");
    const result: Segment[] = [];
    const end = Math.min(entry.end, through?.sectionIndex ?? entry.end);
    for (let i = entry.start; i <= end; i++) {
      const section = sections[i];
      const current = i === through?.sectionIndex ? bound : undefined;
      const doc = current?.doc ?? (await section.createDocument());
      const segments = readRange(
        doc,
        i === entry.start ? entry.from.fragment : undefined,
        i === entry.until.index ? entry.until.fragment : undefined,
        toCfi(section),
        current?.visible,
      );
      result.push(...segments);
    }
    if (!result.length) throw new ContentError("NO_TEXT_LAYER");
    return result;
  }

  return {
    chapters: entries.map(metadata),
    async chaptersThrough(through) {
      const { allowed } = await prefix(through);
      // A chapter may end at another heading within the current file.
      // Only a verified, already reached boundary proves complete coverage.
      const starts = new Set(allowed.map((entry) => entry.from));
      return allowed.map((entry) => ({
        ...metadata(entry),
        clipped: entry.end >= through.sectionIndex && !starts.has(entry.until),
      }));
    },
    readThrough: (id, through) => read(id, through),
    search: (request, signal) => scan(request, signal),
    searchPrefix: (request, through, signal) => scan(request, signal, through),
    read: (id) => read(id),
  };
}
