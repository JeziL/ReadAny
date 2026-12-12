import { type BookDocument, type Chapter, ContentError, type Segment } from "./index";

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
      let cfi: string | undefined;
      if (doc.createRange) {
        const range = doc.createRange();
        range.setStart(start, 0);
        range.setEnd(last, last.length);
        cfi = toCfi(range);
      }
      segments.push({ text: text.trim(), cfi });
    }
    start = undefined;
    last = undefined;
    text = "";
  }
  function walk(element: Element) {
    const id = element.getAttribute("id") || element.getAttribute("name");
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
      if (node.nodeType === 1) walk(node as Element);
      else if (active && (node.nodeType === 3 || node.nodeType === 4)) {
        start ??= node as Text;
        last = node as Text;
        text += node.nodeValue ?? "";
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
  book: { sections?: SpineItem[]; toc?: TocItem[] },
  cfi: { fromRange(range: Range): string; joinIndir(base: string, local: string): string },
): BookDocument {
  const sections = book.sections ?? [];
  const entries = buildChapters(sections, book.toc ?? []);
  return {
    chapters: entries.map(({ id, title, href, path, start, end }) => ({
      id,
      title,
      href,
      path,
      start,
      end,
    })),
    async read(chapterId) {
      const entry = entries.find((e) => e.id === chapterId);
      if (!entry) throw new ContentError("CHAPTER_NOT_FOUND");
      const result: Segment[] = [];
      for (let i = entry.start; i <= entry.end; i++) {
        const section = sections[i];
        const doc = await section.createDocument();
        const segments = readRange(
          doc,
          i === entry.start ? entry.from.fragment : undefined,
          i === entry.until.index ? entry.until.fragment : undefined,
          (range) => {
            try {
              if (section.cfi) return cfi.joinIndir(section.cfi, cfi.fromRange(range));
            } catch {
              // Text remains useful without a precise jump target.
            }
          },
        );
        result.push(...segments);
      }
      if (!result.length) throw new ContentError("NO_TEXT_LAYER");
      return result;
    },
  };
}
