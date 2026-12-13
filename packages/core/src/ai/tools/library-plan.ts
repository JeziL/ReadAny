import {
  deleteGroup,
  getBook,
  getBooks,
  getGroups,
  insertGroup,
  updateBook,
  updateGroup,
} from "../../db/database";
import { emitLibraryChanged } from "../../events/library-events";
import { debouncedSave, loadFromFS } from "../../stores/persist";
import type { Book, BookGroup } from "../../types";

type Preview = { id?: string; title?: string; before: unknown; after: unknown };
export interface LibraryProposal {
  action: unknown;
  count: number;
  changes: Preview[];
  partialFailurePossible: boolean;
}

export type ConfirmLibraryChange = (name: string, proposal: LibraryProposal) => Promise<boolean>;

export function formatLibraryProposal(proposal: LibraryProposal, warning: string) {
  const lines = proposal.changes.map(({ id, title, before, after }, i) => {
    const target = [title && JSON.stringify(title), id].filter(Boolean).join(" · ");
    return [
      `${i + 1}/${proposal.count} ${target}`,
      `${JSON.stringify(before)} → ${JSON.stringify(after)}`,
    ].join("\n");
  });
  if (proposal.partialFailurePossible) lines.unshift(warning);
  return lines.join("\n\n");
}

/** Build the preview and the deferred mutations together. No model input is reparsed after approval. */
export class LibraryPlan {
  private changes: Preview[] = [];
  private checks: Array<() => Promise<boolean>> = [];
  private writes: Array<() => Promise<unknown>> = [];
  private removedTags?: string[];
  private createdGroup?: BookGroup;

  private async observe<T>(load: () => Promise<T>) {
    const value = await load();
    const version = JSON.stringify(value);
    this.checks.push(async () => JSON.stringify(await load()) === version);
    return value;
  }

  book(id: string) {
    return this.observe(() => getBook(id));
  }

  books() {
    return this.observe(getBooks);
  }

  groups() {
    return this.observe(getGroups);
  }

  tags() {
    return this.observe(async () => (await loadFromFS<string[]>("library-tags")) ?? []);
  }

  saveTags(before: string[], after: string[]) {
    this.changes.push({ before, after });
    this.writes.push(async () => debouncedSave("library-tags", after));
  }

  changeBook(book: Book, patch: Partial<Book>) {
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const key of ["tags", "groupId"] as const) {
      if (!(key in patch)) continue;
      before[key] = book[key] ?? null;
      after[key] = patch[key] ?? null;
    }
    if (patch.meta) {
      for (const key of Object.keys(patch.meta) as (keyof Book["meta"])[]) {
        if (patch.meta[key] === book.meta[key]) continue;
        before[key] = book.meta[key] ?? null;
        after[key] = patch.meta[key] ?? null;
      }
    }
    this.changes.push({ id: book.id, title: book.meta.title, before, after });
    this.writes.push(() => updateBook(book.id, patch));
  }

  createGroup(name: string) {
    this.changes.push({ before: null, after: name });
    this.writes.push(async () => {
      this.createdGroup = await insertGroup({ name });
    });
  }

  renameGroup(group: BookGroup, name: string) {
    this.changes.push({ id: group.id, before: group.name, after: name });
    this.writes.push(() => updateGroup(group.id, { name }));
  }

  async removeGroup(group: BookGroup) {
    this.changes.push({ id: group.id, before: group.name, after: null });
    for (const book of await this.books()) {
      if (book.groupId === group.id)
        this.changes.push({
          id: book.id,
          title: book.meta.title,
          before: { groupId: group.id },
          after: { groupId: null },
        });
    }
    this.writes.push(() => deleteGroup(group.id));
  }

  deleteTags(tags: string[]) {
    this.removedTags = tags;
    this.changes.push({ before: tags, after: null });
  }

  async submit(
    name: string,
    action: unknown,
    result: unknown,
    confirm: ConfirmLibraryChange,
    signal?: AbortSignal,
  ) {
    if (!this.changes.length) return result;
    const expires = Date.now() + 120000;
    if (
      signal?.aborted ||
      !(await confirm(name, {
        action,
        count: this.changes.length,
        changes: this.changes,
        partialFailurePossible: this.writes.length > 1 || action === "delete",
      })) ||
      signal?.aborted
    )
      return { error: "CHANGE_CANCELLED" };
    for (const check of this.checks) {
      if (!(await check())) return { error: "CHANGE_STALE" };
    }
    if (Date.now() > expires) return { error: "CHANGE_EXPIRED" };
    let applied = 0;
    try {
      for (const write of this.writes) {
        if (signal?.aborted) return { error: "CHANGE_CANCELLED", applied };
        await write();
        applied++;
      }
      if (signal?.aborted) return { error: "CHANGE_CANCELLED", applied };
      emitLibraryChanged(this.removedTags);
      return this.createdGroup ? { success: true, action, group: this.createdGroup } : result;
    } catch {
      return { error: "CHANGE_FAILED", applied };
    } finally {
      if (applied && (signal?.aborted || applied < this.writes.length)) emitLibraryChanged();
    }
  }
}
