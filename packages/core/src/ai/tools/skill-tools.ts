/**
 * Skill Tools — getSkills, skillToTool
 */
import type { Skill } from "../../types";
import type { ToolDefinition, ToolParameter } from "./tool-types";

/** Query available skills/SOPs */
export function createGetSkillsTool(enabledSkills: Skill[]): ToolDefinition {
  return {
    name: "getSkills",
    description:
      "Query the available skills (SOPs / standard operating procedures) that define how to perform specific tasks. Use this when you need guidance on how to execute a complex task like generating a mindmap, writing a summary, analyzing arguments, etc.",
    parameters: {
      reasoning: {
        type: "string",
        description: "Brief explanation of why you are calling this tool",
      },
      task: {
        type: "string",
        description:
          "Omit to list enabled skills. Otherwise supply a skill ID, task or keyword (e.g. '思维导图', '摘要', 'summary')",
      },
    },
    execute: async (args) => {
      const task = String(args.task ?? "")
        .trim()
        .toLowerCase();
      const allSkills = enabledSkills.filter((skill) => skill.enabled);
      if (!task)
        return {
          availableSkills: allSkills.map(({ id, name, description }) => ({
            id,
            name,
            description,
          })),
        };

      // Fuzzy match by name or description
      const matched = allSkills.filter(
        (s) =>
          s.name?.toLowerCase().includes(task) ||
          s.description?.toLowerCase().includes(task) ||
          s.id?.toLowerCase().includes(task),
      );

      if (matched.length > 0) {
        return {
          found: matched.length,
          skills: matched.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            prompt: s.prompt,
            parameters: s.parameters.map((p) => ({
              name: p.name,
              type: p.type,
              description: p.description,
              required: p.required,
            })),
          })),
        };
      }

      // No match — return all available skill names
      return {
        found: 0,
        message: `No skill matched "${task}". Available skills:`,
        availableSkills: allSkills.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
        })),
      };
    },
  };
}

/** Convert a Skill to a ToolDefinition */
export function skillToTool(skill: Skill): ToolDefinition {
  const parameters: Record<string, ToolParameter> = {
    reasoning: {
      type: "string",
      description: "Brief explanation of why you are calling this skill",
    },
  };
  for (const param of skill.parameters) {
    parameters[param.name] = {
      type: param.type,
      description: param.description,
      required: param.required,
    };
  }

  return {
    name: skill.id,
    description: `[${skill.name}] ${skill.description}`,
    parameters,
    execute: async (args) => {
      // Return the skill's prompt + args so the agent can use the skill's SOP
      // The LLM will use the skill prompt as guidance for its response
      return {
        skillId: skill.id,
        skillName: skill.name,
        skillPrompt: skill.prompt,
        args,
        instruction:
          "Follow the skill prompt above to complete this task. Use the provided parameters and context.",
      };
    },
  };
}
