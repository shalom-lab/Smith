import { z } from "zod"
import type { ToolSpec } from "../model/adapter.js"
import { spawnToolSchema } from "../orchestration/protocol.js"
import { askSchema } from "./questions.js"
import { toolCategorySchema } from "./categories.js"

export const searchToolsSchema = z.object({
  query: z.string().trim().min(1).optional(),
  category: toolCategorySchema.optional().describe("Exact functional category, for example file, history or note."),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(32).optional()
})
export const expandToolSchema = z.object({ name: z.string().min(1) })

export const builtinSpecs: readonly ToolSpec[] = [
  { name: "search_tools", description: "Browse granted tools by category or search names and descriptions. For earlier work, look for search_history or read_file. With category or limit, returns items, hasMore and nextCursor. Continue with the same filters.", inputSchema: z.toJSONSchema(searchToolsSchema) },
  { name: "expand_tool", description: "Load a matching tool for this execution", inputSchema: z.toJSONSchema(expandToolSchema) },
  { name: "ask_user", description: "Ask for missing information. For earlier work, first check the conversation or workspace with available tools; ask if the reference is still unclear.", inputSchema: z.toJSONSchema(askSchema) },
  { name: "spawn_agent", description: "Delegate one task (role, task) or parallel tasks (tasks array).", inputSchema: z.toJSONSchema(spawnToolSchema) }
]
