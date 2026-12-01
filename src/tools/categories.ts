import { z } from "zod"

/** One host-declared functional category per tool. Hosts may add their own flat identifiers. */
export const toolCategorySchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, "需要 1 至 64 个字符的单层工具分类标识")
export type ToolCategory = z.infer<typeof toolCategorySchema>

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
