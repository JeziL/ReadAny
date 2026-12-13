import type { Book, ReadingContext, Skill } from "../../types";
import { ReadingSources } from "../reading-sources";
import { createGetAnnotationsTool } from "./annotation-tools";
import {
  createClassifyBooksTool,
  createListBooksTool,
  createManageBookGroupsTool,
  createManageBookTagsTool,
  createReadingStatsTool,
  createSearchAllHighlightsTool,
  createSearchAllNotesTool,
  createTagBooksTool,
  createUpdateBookMetadataTool,
} from "./library-tools";
import { type ConfirmLibraryChange, LibraryPlan } from "./library-plan";
import { createMindmapTool } from "./mindmap-tools";
import { createReadingTools } from "./reading-tools";
import { createGetSkillsTool } from "./skill-tools";
import type { ToolDefinition } from "./tool-types";

// Re-export types and key functions for external consumers
export type { ToolDefinition, ToolParameter } from "./tool-types";
export { getContextTools } from "./context-tools";

/** Get general (non-book-specific) tools */
function getGeneralTools(options: ToolOptions): ToolDefinition[] {
  let writeQueue = Promise.resolve();
  const submitted = new Map<string, Promise<unknown>>();
  function protect(factory: (plan: LibraryPlan) => ToolDefinition): ToolDefinition {
    const tool = factory(new LibraryPlan());
    return {
      ...tool,
      execute(args) {
        const { reasoning: _reasoning, ...changes } = args;
        const key = JSON.stringify([
          tool.name,
          Object.entries(changes).sort(([a], [b]) => a.localeCompare(b)),
        ]);
        const previous = submitted.get(key);
        if (previous) return previous;
        const request = writeQueue.then(async () => {
          if (options.signal?.aborted || !options.confirmChange) return { error: "SCOPE_DENIED" };
          const plan = new LibraryPlan();
          try {
            const result = await factory(plan).execute(changes);
            return await plan.submit(
              tool.name,
              changes.action,
              result,
              options.confirmChange,
              options.signal,
            );
          } catch {
            return { success: false, error: "INVALID_CHANGE" };
          }
        });
        submitted.set(key, request);
        writeQueue = request.then(
          () => {},
          () => {},
        );
        return request;
      },
      waitsForConfirmation: true,
    };
  }

  const readOnly = [
    createListBooksTool(),
    createSearchAllHighlightsTool(),
    createSearchAllNotesTool(),
    createReadingStatsTool(),
    createGetSkillsTool(options.enabledSkills),
    createMindmapTool(),
    createClassifyBooksTool(),
  ];
  if (!options.confirmChange) {
    const groups = () => createManageBookGroupsTool(new LibraryPlan());
    return [
      ...readOnly,
      {
        name: "listBookGroups",
        description: "List library groups, IDs and book counts. Read only.",
        parameters: {},
        execute: () => groups().execute({ action: "list" }),
      },
    ];
  }
  return [
    ...readOnly,
    protect(createTagBooksTool),
    protect(createManageBookTagsTool),
    protect(createUpdateBookMetadataTool),
    protect(createManageBookGroupsTool),
  ];
}

export interface ToolOptions {
  bookId?: string | null;
  book?: Book | null;
  snapshot?: ReadingContext | null;
  sources?: ReadingSources;
  signal?: AbortSignal;
  confirmChange?: ConfirmLibraryChange;
  spoilerFree?: boolean;
  isVectorized: boolean;
  enabledSkills: Skill[];
}

/** Capabilities are a function of application state. No user message enters registration. */
export function getAvailableTools(options: ToolOptions): ToolDefinition[] {
  const bookId = options.bookId || options.book?.id;
  return bookId
    ? [
        ...createReadingTools({
          ...options,
          bookId,
          sources: options.sources ?? new ReadingSources(options.book?.fileHash),
        }),
        ...(options.spoilerFree ? [] : [createGetAnnotationsTool(bookId)]),
        createMindmapTool(),
        createGetSkillsTool(options.enabledSkills),
      ]
    : getGeneralTools(options);
}
