import { smithToolCategories } from "./categories.js"
import { z } from "zod"
import type { PromptManager } from "../config/prompts.js"
import { waitWithSignal } from "../core/abort.js"
import { failure, success } from "../core/result.js"
import { splitsCharacter } from "../core/text.js"
import type { ToolRegistry } from "./registry.js"
import type { Result } from "../interfaces/result.js"

const listInput = z.strictObject({
  query: z.string().trim().max(256).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(20).default(8)
})
const readInput = z.strictObject({
  id: z.string().min(1).max(256).optional().describe("list_prompt_presets 返回的用户提示词模板 ID，省略时读取默认模板"),
  offset: z.number().int().nonnegative().default(0),
  length: z.number().int().min(2).max(2048).default(1024)
})

/** Bind only the user shortcut catalog that this host intends to share with the agent. */
export function registerPromptPresetTools(registry: ToolRegistry,
  prompts: Pick<PromptManager, "kind" | "list" | "get" | "getDefault">): Result<void> {
  if (prompts.kind !== "user") return failure("提示词工具需要用户快捷提示词目录")
  return registry.registerBuiltinGroup(smithToolCategories.prompt, group => {
    const listed = group.register("list_prompt_presets",
      "查找用户快捷提示词预设。Find shortcuts by name or description. Returns IDs and summaries. Continue with nextCursor.",
      listInput, async ({ query, cursor, limit }, signal) => {
        const loaded = await waitWithSignal(signal, () => prompts.list())
        if (!loaded.ok) return loaded
        const term = query?.toLowerCase()
        const matches = loaded.data.filter(preset => (!cursor || preset.id > cursor) &&
          (!term || preset.name.toLowerCase().includes(term) || preset.description?.toLowerCase().includes(term)))
          .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        const items = matches.slice(0, limit).map(({ id, name, description, isDefault }) =>
          ({ id, name: name.slice(0, 128), description: (description ?? "").slice(0, 192), isDefault }))
        return success({ items, nextCursor: matches.length > limit ? items[items.length - 1].id : null })
      })
    if (!listed.ok) return listed
    return group.register("read_prompt_preset",
      "读取用户快捷提示词预设。Read a shortcut as text. Omit id for the default. Continue with nextOffset.",
      readInput, async ({ id: templateId, offset, length }, signal) => {
        const loaded = await waitWithSignal(signal, () => templateId === undefined ? prompts.getDefault() : prompts.get(templateId))
        if (!loaded.ok) return loaded
        const preset = loaded.data
        if (!preset) return failure(templateId === undefined ? "没有默认用户快捷提示词" : "用户快捷提示词不存在")
        if (offset > preset.content.length || splitsCharacter(preset.content, offset)) return failure("正文偏移量无效")
        let end = Math.min(offset + length, preset.content.length)
        if (splitsCharacter(preset.content, end)) end--
        return success({ id: preset.id, content: preset.content.slice(offset, end),
          nextOffset: end < preset.content.length ? end : null })
      })
  })
}
