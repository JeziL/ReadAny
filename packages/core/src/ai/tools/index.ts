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
import { createMindmapTool } from "./mindmap-tools";
import { createReadingTools } from "./reading-tools";
import { createGetSkillsTool, skillToTool } from "./skill-tools";
import type { ToolDefinition } from "./tool-types";

// Re-export types and key functions for external consumers
export type { ToolDefinition, ToolParameter } from "./tool-types";
export { getContextTools } from "./context-tools";

/** Get general (non-book-specific) tools */
function getGeneralTools(options: ToolOptions): ToolDefinition[] {
  let writeQueue = Promise.resolve();
  function protect(tool: ToolDefinition): ToolDefinition {
    return {
      ...tool,
      execute(args) {
        if (tool.name === "manageBookGroups" && args.action === "list") return tool.execute(args);
        const request = writeQueue.then(async () => {
          if (options.signal?.aborted || !options.confirmChange) return { error: "SCOPE_DENIED" };
          const { reasoning: _reasoning, ...changes } = args;
          const confirmed = await options.confirmChange(tool.name, changes);
          if (!confirmed || options.signal?.aborted) return { error: "CHANGE_CANCELLED" };
          return tool.execute(args);
        });
        writeQueue = request.then(
          () => {},
          () => {},
        );
        return request;
      },
      // Waiting for human confirmation must not leave a timed-out write running.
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
    const groups = createManageBookGroupsTool();
    return [
      ...readOnly,
      {
        name: "listBookGroups",
        description: "List library groups, IDs and book counts. Read only.",
        parameters: {},
        execute: () => groups.execute({ action: "list" }),
      },
    ];
  }
  return [
    ...readOnly,
    protect(createTagBooksTool()),
    protect(createManageBookTagsTool()),
    protect(createUpdateBookMetadataTool()),
    protect(createManageBookGroupsTool()),
  ];
}

export interface ToolOptions {
  bookId?: string | null;
  book?: Book | null;
  snapshot?: ReadingContext | null;
  sources?: ReadingSources;
  signal?: AbortSignal;
  confirmChange?: (name: string, changes: Record<string, unknown>) => Promise<boolean>;
  spoilerFree?: boolean;
  isVectorized: boolean;
  enabledSkills: Skill[];
}

/** Capabilities are a function of application state. No user message enters registration. */
export function getAvailableTools(options: ToolOptions): ToolDefinition[] {
  const { enabledSkills } = options;
  const bookId = options.bookId || options.book?.id;
  const tools = bookId
    ? [
        ...createReadingTools({
          ...options,
          bookId,
          sources: options.sources ?? new ReadingSources(),
        }),
        ...(options.spoilerFree ? [] : [createGetAnnotationsTool(bookId)]),
        createMindmapTool(),
        createGetSkillsTool(options.enabledSkills),
      ]
    : getGeneralTools(options);
  // Custom skills return instructions only. They must not shadow any native
  // capability (including one withheld in this particular conversation).
  const reserved = new Set([
    ...tools.map((t) => t.name),
    "get_toc",
    "read_chapter",
    "read_passage",
    "search_book",
    "getAnnotations",
    "listBookGroups",
    "listBooks",
    "searchAllHighlights",
    "searchAllNotes",
    "getReadingStats",
    "classifyBooks",
    "tagBooks",
    "manageBookTags",
    "updateBookMetadata",
    "manageBookGroups",
  ]);
  for (const skill of enabledSkills) {
    if (
      !skill.enabled ||
      skill.builtIn ||
      reserved.has(skill.id) ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(skill.id)
    )
      continue;
    reserved.add(skill.id);
    tools.push(skillToTool(skill));
  }
  return tools;
}
