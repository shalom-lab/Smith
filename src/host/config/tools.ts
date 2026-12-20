import { smithToolCategories } from "../../kernel/tools/categories.js"
import { z } from "zod"
import type { PromptManager } from "./prompts.js"
import type { ProviderManager } from "./providers.js"
import { redactText } from "../../kernel/logging/redact.js"
import { waitWithSignal } from "../../kernel/abort.js"
import { failure, success } from "../../kernel/result.js"
import { splitsCharacter } from "../../kernel/text.js"
import type { Result } from "../../interfaces/result.js"
import type { ToolDefinition } from "../../interfaces/tools.js"

const listInput = z.strictObject({
  query: z.string().trim().max(256).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(20).default(8)
})
const readInput = z.strictObject({
  id: z.string().min(1).max(256).optional(),
  offset: z.number().int().nonnegative().default(0),
  length: z.number().int().min(2).max(2048).default(1024)
})

/** Bind only the user shortcut catalog that this host intends to share with the agent. */
export function promptPresetTools(prompts: Pick<PromptManager, "kind" | "list" | "get" | "getDefault">): Result<ToolDefinition[]> {
  if (prompts.kind !== "user") return failure("提示词工具需要用户快捷提示词目录")
  return success([
    {
      name: "list_prompt_presets", category: smithToolCategories.prompt, readOnly: true, inputSchema: listInput,
      description: "查找用户快捷提示词预设。Find shortcuts by name or description. Returns IDs and summaries. Continue with nextCursor.",
      async execute({ query, cursor, limit }, { signal }) {
        const loaded = await waitWithSignal(signal, () => prompts.list())
        if (!loaded.ok) return loaded
        const term = query?.toLowerCase()
        const matches = loaded.data.filter(preset => (!cursor || preset.id > cursor) &&
          (!term || preset.name.toLowerCase().includes(term) || preset.description?.toLowerCase().includes(term)))
          .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        const items = matches.slice(0, limit).map(({ id, name, description, isDefault }) =>
          ({ id, name: name.slice(0, 128), description: (description ?? "").slice(0, 192), isDefault }))
        return success({ items, nextCursor: matches.length > limit ? items[items.length - 1].id : null })
      }
    } satisfies ToolDefinition<z.output<typeof listInput>>,
    {
      name: "read_prompt_preset", category: smithToolCategories.prompt, readOnly: true, inputSchema: readInput,
      description: "读取用户快捷提示词预设。Read a shortcut as text. Omit id for the default. Continue with nextOffset.",
      async execute({ id, offset, length }, { signal }) {
        const loaded = await waitWithSignal(signal, () => id === undefined ? prompts.getDefault() : prompts.get(id))
        if (!loaded.ok) return loaded
        const preset = loaded.data
        if (!preset) return failure(id === undefined ? "没有默认用户快捷提示词" : "用户快捷提示词不存在")
        if (offset > preset.content.length || splitsCharacter(preset.content, offset)) return failure("正文偏移量无效")
        let end = Math.min(offset + length, preset.content.length)
        if (splitsCharacter(preset.content, end)) end--
        return success({ id: preset.id, content: preset.content.slice(offset, end),
          nextOffset: end < preset.content.length ? end : null })
      }
    } satisfies ToolDefinition<z.output<typeof readInput>>
  ])
}

const modelPage = z.strictObject({
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(32).optional()
})

function displayName(value: string) {
  const text = redactText(value)
  return text.length > 256 ? text.slice(0, 255) + "…" : text
}

interface ModelCatalogPage {
  items: { providerId: string; providerName: string; modelId: string; modelName: string }[]
  nextCursor: number | null
}

export function modelCatalogTool(providers: Pick<ProviderManager, "list">): ToolDefinition<z.output<typeof modelPage>, ModelCatalogPage> {
  return {
    name: "list_models", category: smithToolCategories.model, readOnly: true, inputSchema: modelPage,
    description: "列出宿主配置的 Provider 和模型名称。每行一个模型，超过 256 字符的名称以省略号结尾。用 nextCursor 继续读取。",
    async execute({ cursor = 0, limit = 10 }, { signal }): Promise<Result<ModelCatalogPage>> {
      try {
        const result = await waitWithSignal(signal, () => providers.list())
        if (!result.ok) return failure("读取模型目录失败")
        const items: ModelCatalogPage["items"] = []
        let offset = cursor
        for (const { id, name, models } of result.data) {
          if (offset >= models.length) {
            offset -= models.length
            continue
          }
          for (let index = offset; index < models.length; index++) {
            if (items.length === limit) return success({ items, nextCursor: cursor + items.length })
            items.push({ providerId: displayName(id), providerName: displayName(name), modelId: models[index].id, modelName: displayName(models[index].name || models[index].id) })
          }
          offset = 0
        }
        return success({ items, nextCursor: null })
      } catch { return failure(signal.aborted ? "读取模型目录已取消" : "读取模型目录失败") }
    }
  }
}
