import { z } from "zod"
import { emitSafely } from "../core/events.js"
import { describe, failure, success } from "../core/result.js"
import type { Result } from "../interfaces/result.js"
import type { EventSink } from "../interfaces/events.js"
import type { IStorage } from "../interfaces/storage.js"
import type { SessionOwnership } from "../interfaces/session.js"
import { memoryEntrySchema, memoryQuerySchema, type MemoryChange, type MemoryQuery, type MemoryPage, type MemoryStore } from "../interfaces/memory.js"
import { storageOwner } from "../storage/coordination.js"
import { removeIfPresent } from "../storage/remove.js"

const changeSchema = memoryEntrySchema.extend({ value: memoryEntrySchema.shape.value.nullable() })
const operation = z.string().min(1).max(512)
const snapshot = z.strictObject({
  items: z.array(memoryEntrySchema),
  receipts: z.array(z.strictObject({ id: operation, digest: z.string() }))
})
type Snapshot = z.infer<typeof snapshot>
const revision = (data: Snapshot) => data.receipts[0]?.id ?? ""
const key = (id: string) => JSON.stringify(["smith:memory:v1", id])

// Receipts survive overwrites and deletion without retaining the forgotten text.
async function digest(change: MemoryChange) {
  const bytes = new TextEncoder().encode(JSON.stringify([change.key, change.value]))
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

/** One atomic snapshot per session, with the most recently changed facts first. */
export class SessionMemory implements MemoryStore {
  constructor(private readonly storage: IStorage, private readonly owner: SessionOwnership = storageOwner(storage),
    private readonly events?: EventSink) {}

  private async load(id: string): Promise<Result<Snapshot>> {
    const raw = await this.storage.get(key(id))
    if (!raw.ok) return raw
    const parsed = snapshot.safeParse(raw.data ?? { items: [], receipts: [] })
    return parsed.success ? success(parsed.data) : failure("会话记忆数据格式无效")
  }

  private withData<T>(id: string, work: (data: Snapshot) => Result<T> | Promise<Result<T>>): Promise<Result<T>> {
    if (!id?.trim()) return Promise.resolve(failure("缺少会话标识"))
    return this.owner.runExclusive<T>(key(id), async () => {
      const loaded = await this.load(id)
      return loaded.ok ? work(loaded.data) : loaded
    })
  }

  revision(id: string) { return this.withData(id, data => success(revision(data))) }

  search(id: string, query: MemoryQuery = {}): Promise<Result<MemoryPage>> {
    const parsed = memoryQuerySchema.safeParse(query)
    if (!parsed.success) return Promise.resolve(failure(parsed.error.message, 400))
    const { query: text, cursor = 0, limit = 8 } = parsed.data
    const term = text?.toLowerCase()
    return this.withData(id, data => {
      const matches = term ? data.items.filter(item =>
        item.key.toLowerCase().includes(term) || item.value.toLowerCase().includes(term)) : data.items
      const items = matches.slice(cursor, cursor + limit)
      const end = cursor + items.length
      return success({ items, nextCursor: end < matches.length ? end : null })
    })
  }

  async committed(id: string, operationId: string, input: MemoryChange): Promise<Result<boolean>> {
    const parsed = changeSchema.safeParse(input)
    if (!parsed.success) return failure(parsed.error.message, 400)
    const hash = await digest(parsed.data)
    return this.withData(id, data => success(data.receipts.some(r => r.id === operationId && r.digest === hash)))
  }

  async change(id: string, input: MemoryChange,
    options: { operationId?: string; revision?: string; signal?: AbortSignal } = {}): Promise<Result<void>> {
    const parsed = changeSchema.safeParse(input)
    if (!parsed.success) return failure(parsed.error.message, 400)
    const change = parsed.data
    const op = options.operationId ?? crypto.randomUUID()
    if (!operation.safeParse(op).success) return failure("记忆操作标识无效", 400)
    const hash = await digest(change)
    return this.withData<void>(id, async data => {
      options.signal?.throwIfAborted()
      const prior = data.receipts.find(r => r.id === op)
      if (prior) return prior.digest === hash ? success(undefined) : failure("操作标识已用于其他记忆变更", 409)
      if (options.revision !== undefined && options.revision !== revision(data))
        return failure("会话记忆已变化，请重新确认", 409)
      const items = data.items.filter(item => item.key !== change.key)
      if (change.value === null) {
        if (items.length === data.items.length) return failure("此记忆不存在", 404)
      } else items.unshift({ key: change.key, value: change.value })
      const receipts = [{ id: op, digest: hash }, ...data.receipts.slice(0, 63)]
      const saved = await this.storage.set(key(id), { items, receipts }).catch(err => failure(describe(err)))
      if (!saved.ok) {
        const confirmed = await this.load(id)
        if (!confirmed.ok || revision(confirmed.data) !== op) return saved
      }
      emitSafely(this.events, { type: "memory_changed", sessionId: id, detail: change.value === null ? "deleted" : "saved" })
      return success(undefined)
    })
  }

  removeSession(id: string): Promise<Result<void>> {
    if (!id?.trim()) return Promise.resolve(failure("缺少会话标识"))
    return this.owner.runExclusive(key(id), async () => {
      const removed = await removeIfPresent(this.storage, key(id))
      if (removed.ok) emitSafely(this.events, { type: "memory_changed", sessionId: id, detail: "cleared" })
      return removed
    })
  }
}
