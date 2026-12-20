export { toolCategorySchema, type ToolCategory } from "../../interfaces/tools.js"

export const smithToolCategories = Object.freeze({
  file: "file", history: "history", memory: "memory", plan: "plan", status: "status", diagnostics: "diagnostics",
  model: "model", prompt: "prompt", discovery: "discovery", interaction: "interaction", delegation: "delegation", other: "other"
} as const)
