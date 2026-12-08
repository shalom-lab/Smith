import type { ToolCategory } from "../../interfaces/tools.js"

export { toolCategorySchema, type ToolCategory } from "../../interfaces/tools.js"

export const smithToolCategories = Object.freeze({
  file: "file", history: "history", note: "note", plan: "plan", status: "status", diagnostics: "diagnostics",
  model: "model", prompt: "prompt", discovery: "discovery", interaction: "interaction", delegation: "delegation", other: "other"
} as const)

const runtimeCategories = new Map<string, ToolCategory>([
  ["search_tools", smithToolCategories.discovery], ["expand_tool", smithToolCategories.discovery],
  ["ask_user", smithToolCategories.interaction], ["spawn_agent", smithToolCategories.delegation]
])
export function builtinToolCategory(name: string): ToolCategory {
  return runtimeCategories.get(name) ?? smithToolCategories.other
}
