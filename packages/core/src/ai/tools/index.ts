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
    createGetSkillsTool(),
    createMindmapTool(),
    createClassifyBooksTool(),
  ];
  if (!options.confirmChange) return readOnly;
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
  const { bookId, enabledSkills } = options;
  if (!bookId) {
    const general = getGeneralTools(options);
    const reserved = new Set(general.map((t) => t.name));
    return [
      ...general,
      ...enabledSkills
        .filter((s) => s.enabled && !s.builtIn && !reserved.has(s.id))
        .map(skillToTool),
    ];
  }
  const tools = [createMindmapTool(), createGetSkillsTool()];
  if (!options.spoilerFree) {
    tools.unshift(
      ...createReadingTools({
        ...options,
        bookId,
        sources: options.sources ?? new ReadingSources(),
      }),
      createGetAnnotationsTool(bookId),
    );
  }
  return tools;
}
