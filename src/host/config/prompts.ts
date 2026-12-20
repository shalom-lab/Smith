import { z } from "zod"
import { failure, success } from "../../kernel/result.js"
import { Catalog } from "../../kernel/storage/catalog.js"
import { settingsChanged } from "./events.js"
import type { EventSink } from "../../interfaces/events.js"
import type { Result } from "../../interfaces/result.js"
import type { IStorage } from "../../interfaces/storage.js"
import type { SessionLock } from "../../interfaces/persistence.js"
import {
  type PromptTemplate, type PromptKind, promptTemplateSchema, type PromptInput, promptInputSchema
} from "../../interfaces/config.js"

export type { PromptTemplate, PromptInput, PromptKind } from "../../interfaces/config.js"

export class PromptManager {
  private readonly catalog: Catalog<PromptTemplate[]>
  constructor(storage: IStorage, owner?: SessionLock, events?: EventSink, readonly kind: PromptKind = "system") {
    // The original key contains system prompts. A user shortcut has its own default.
    const key = kind === "system" ? "smith:prompts" : "smith:user-prompts"
    this.catalog = new Catalog(storage, key, z.array(promptTemplateSchema), () => [], owner,
      () => settingsChanged(events, "prompts_changed"))
  }

  list() { return this.catalog.read() }

  async get(templateId: string): Promise<Result<PromptTemplate | null>> {
    const items = await this.list()
    return items.ok ? success(items.data.find(item => item.id === templateId) ?? null) : items
  }

  async getDefault(): Promise<Result<PromptTemplate | null>> {
    const items = await this.list()
    return items.ok ? success(items.data.find(item => item.isDefault) ?? null) : items
  }

  create(input: PromptInput): Promise<Result<PromptTemplate>> {
    return this.catalog.edit(items => {
      const parsed = promptInputSchema.safeParse(input)
      if (!parsed.success) return failure("提示词模板需要名称和内容")
      const item = { ...parsed.data, id: crypto.randomUUID(), createdAt: Date.now() }
      if (item.description === undefined) delete item.description
      if (item.isDefault) for (const other of items) other.isDefault = false
      items.push(item)
      return success(item)
    })
  }

  update(templateId: string, patch: Partial<PromptInput>): Promise<Result<void>> {
    return this.catalog.edit(items => {
      const item = items.find(row => row.id === templateId)
      if (!item) return failure("提示词模板不存在")
      const parsed = promptInputSchema.safeParse({ ...item, ...patch })
      if (!parsed.success) return failure("提示词模板需要名称和内容")
      if (parsed.data.isDefault) for (const other of items) other.isDefault = false
      Object.assign(item, parsed.data)
      if (item.description === undefined) delete item.description
      return success(undefined)
    })
  }

  setDefault(templateId: string) { return this.update(templateId, { isDefault: true }) }

  delete(templateId: string): Promise<Result<void>> {
    return this.catalog.edit(items => {
      const index = items.findIndex(row => row.id === templateId)
      if (index >= 0) items.splice(index, 1)
      return success(undefined)
    })
  }
}
