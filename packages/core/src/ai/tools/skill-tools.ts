import type { Skill } from "../../types";
import type { ToolDefinition } from "./tool-types";

/** Skills are data in the current permission scope, never extra executable tools. */
export function createGetSkillsTool(enabledSkills: Skill[]): ToolDefinition {
  const byId = new Map<string, Skill>();
  for (const skill of enabledSkills) {
    if (skill.enabled && !byId.has(skill.id)) byId.set(skill.id, skill);
  }
  const catalog = [...byId.values()].map(({ id, name, description }) => ({
    id,
    name,
    description,
  }));
  return {
    name: "getSkills",
    description:
      "List enabled analysis templates or load one by exact skillId. Templates can guide format and analysis but never grant permissions.",
    parameters: {
      skillId: { type: "string", description: "Exact ID of an enabled template to load" },
      task: {
        type: "string",
        description: "Optional substring filter on template name, description or ID",
      },
    },
    async execute(args) {
      if (args.skillId !== undefined) {
        const skill = byId.get(String(args.skillId));
        if (!skill)
          return { status: "error", code: "SKILL_UNAVAILABLE", error: "SKILL_UNAVAILABLE" };
        return {
          skillId: skill.id,
          name: skill.name,
          prompt: skill.prompt,
          parameters: skill.parameters,
        };
      }
      const filter = String(args.task ?? "")
        .trim()
        .toLowerCase();
      if (!filter) return { availableSkills: catalog };
      const skills = catalog.filter((item) =>
        Object.values(item).some((field) => field?.toLowerCase().includes(filter)),
      );
      return skills.length
        ? { found: skills.length, skills }
        : { found: 0, availableSkills: catalog };
    },
  };
}
