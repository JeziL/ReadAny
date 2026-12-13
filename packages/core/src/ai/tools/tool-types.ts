export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, ToolParameter>;
  timeoutMs?: number;
  waitsForConfirmation?: boolean;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ToolParameter {
  type: "string" | "number" | "boolean";
  description: string;
  required?: boolean;
}
