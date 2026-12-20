import { z } from "zod"
import { failure, success } from "../result.js"
import { defineTool } from "./definition.js"
import { smithToolCategories, toolCategorySchema } from "./categories.js"
import { toolInfo, type ToolRegistry } from "./registry.js"
import type { ToolAccess, ToolDefinition, ToolInfo, ToolSearchPage } from "../../interfaces/tools.js"

/** 授权里有可发现工具时，分发器才提供 search_tools 和 expand_tool。 */
export function hasDiscoverable(access: ToolAccess): boolean {
  return Object.values(access.tools).some(grant => grant?.visibility === "discoverable")
}

function granted(registry: ToolRegistry, access: ToolAccess, name: string) {
  const tool = registry.get(name)
  const grant = access.tools[name]
  return tool && grant && grant.permission !== "deny" && grant.registrationId === tool.registrationId ? { tool, grant } : undefined
}

const searchArgs = z.strictObject({
  query: z.string().max(200).optional(), category: toolCategorySchema.optional(),
  cursor: z.string().optional(), limit: z.int().min(1).max(32).optional()
})

export function searchTool(registry: ToolRegistry, access: ToolAccess): ToolDefinition {
  return defineTool({
    name: "search_tools", category: smithToolCategories.discovery, readOnly: true, inputSchema: searchArgs,
    description: "Search the tools granted to this task by name or description. Use expand_tool to load a discoverable tool before calling it.",
    async execute({ query = "", category, cursor, limit = 8 }) {
      const needle = query.trim().toLowerCase()
      const items: ToolInfo[] = []
      for (const name of Object.keys(access.tools).sort()) {
        const found = granted(registry, access, name)
        if (!found || (cursor !== undefined && name <= cursor)) continue
        if (category !== undefined && found.tool.category !== category) continue
        if (needle && !(name + " " + (found.tool.def.title ?? "") + " " + found.tool.def.description).toLowerCase().includes(needle)) continue
        if (items.length === limit) return success<ToolSearchPage>({ items, hasMore: true, nextCursor: items[limit - 1].name })
        items.push(toolInfo(found.tool))
      }
      return success<ToolSearchPage>({ items, hasMore: false })
    }
  })
}

/** expand_tool 把可发现工具记到任务上，下一步起它出现在模型的工具列表里。 */
export function expandTool(registry: ToolRegistry, access: ToolAccess, expand: (name: string) => void): ToolDefinition {
  return defineTool({
    name: "expand_tool", category: smithToolCategories.discovery, idempotent: true,
    inputSchema: z.strictObject({ name: z.string().min(1) }),
    description: "Load a discoverable tool found by search_tools so it can be called from the next step.",
    async execute({ name }) {
      const found = granted(registry, access, name)
      if (!found) return failure("工具未开放：" + name, 404)
      if (found.grant.visibility === "discoverable") expand(name)
      return success({ name, description: found.tool.def.description, inputSchema: found.tool.spec.inputSchema })
    }
  })
}
