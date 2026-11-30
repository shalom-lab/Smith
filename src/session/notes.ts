import { z } from "zod"
import { emitSafely, type EventSink } from "../core/events.js"
import { describe, failure, success, type Result } from "../core/result.js"
import { storageOwner } from "../storage/coordination.js"
import { removeIfPresent } from "../storage/remove.js"
import type { IStorage } from "../storage/storage.js"
import type { SessionOwnership } from "./ownership.js"

const idSchema = z.string().min(1).max(512)
export const noteInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  body: z.string().min(1).max(4096).refine(text => text.trim().length > 0)
})
export const notePageSchema = z.strictObject({
  cursor: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(32).optional()
})
export const noteLookupSchema = z.strictObject({ id: idSchema })
const summarySchema = z.strictObject({
  id: idSchema, sequence: z.number().int().positive(), title: noteInputSchema.shape.title,
  createdAt: z.number().int().nonnegative()
})
const bodySchema = z.strictObject({ sequence: summarySchema.shape.sequence, body: noteInputSchema.shape.body })
const headerSchema = z.strictObject({ count: z.number().int().nonnegative(), deleting: z.boolean().optional() })

export type SessionNoteInput = z.infer<typeof noteInputSchema>
export type SessionNoteSummary = z.infer<typeof summarySchema>
export interface SessionNote extends SessionNoteSummary { body: string }
export interface SessionNotePage { items: SessionNoteSummary[]; nextCursor: number | null }

// One extra directory slot can exist past count while an append is being committed.
const key = (sessionId: string, ...path: (string | number)[]) => JSON.stringify(["smith:notes:v1", sessionId, ...path])

/** Immutable notes in append order. Pass a cross-context owner for shared persistent drivers. */
export class SessionNotes {
  constructor(private readonly storage: IStorage, private readonly owner: SessionOwnership = storageOwner(storage),
    private readonly events?: EventSink) {}

  private withSession<T>(sessionId: string, work: () => Promise<Result<T>>): Promise<Result<T>> {
    if (typeof sessionId !== "string" || !sessionId.trim()) return Promise.resolve(failure("笔记需要有效的会话标识"))
    return this.owner.runExclusive(key(sessionId), work)
  }

  private async get<T>(name: string, schema: z.ZodType<T>): Promise<Result<T | null>> {
    const value = await this.storage.get(name)
    if (!value.ok) return value
    if (value.data === null) return success(null)
    const parsed = schema.safeParse(value.data)
    return parsed.success ? success(parsed.data) : failure("会话笔记数据格式无效")
  }

  private async count(sessionId: string): Promise<Result<number>> {
    const header = await this.get(key(sessionId), headerSchema)
    if (!header.ok) return header
    return header.data?.deleting ? failure("会话笔记正在清理") : success(header.data?.count ?? 0)
  }

  private async slot(sessionId: string, sequence: number) {
    const row = await this.get(key(sessionId, sequence), summarySchema)
    if (!row.ok || row.data === null || row.data.sequence === sequence) return row
    return failure("会话笔记目录序号不匹配")
  }

  private async find(sessionId: string, id: string, count: number): Promise<Result<SessionNote | null>> {
    const row = await this.get(key(sessionId, "body", id), bodySchema)
    if (!row.ok) return row
    if (row.data === null || row.data.sequence > count) return success(null)
    const summary = await this.slot(sessionId, row.data.sequence)
    if (!summary.ok) return summary
    if (!summary.data || summary.data.id !== id) return failure("会话笔记目录与正文不匹配")
    return success({ ...summary.data, body: row.data.body })
  }

  save(sessionId: string, input: SessionNoteInput, options: { operationId?: string; signal?: AbortSignal } = {}):
    Promise<Result<SessionNoteSummary>> {
    const parsed = noteInputSchema.safeParse(input)
    if (!parsed.success) return Promise.resolve(failure(parsed.error.message))
    const id = options.operationId ?? crypto.randomUUID()
    if (!idSchema.safeParse(id).success) return Promise.resolve(failure("笔记操作标识无效"))
    const { title, body } = parsed.data
    const { signal } = options
    return this.withSession(sessionId, async () => {
      signal?.throwIfAborted()
      const count = await this.count(sessionId)
      if (!count.ok) return count
      const prior = await this.find(sessionId, id, count.data)
      if (!prior.ok) return prior
      if (prior.data) {
        const { body: savedBody, ...summary } = prior.data
        return savedBody === body && summary.title === title ? success(summary) : failure("此操作标识已保存其他内容")
      }
      const sequence = count.data + 1
      if (!Number.isSafeInteger(sequence)) return failure("会话笔记序号已用尽")
      const staged = await this.slot(sessionId, sequence)
      if (!staged.ok) return staged
      if (staged.data && staged.data.id !== id) {
        const discarded = await removeIfPresent(this.storage, key(sessionId, "body", staged.data.id))
        if (!discarded.ok) return discarded
      }
      signal?.throwIfAborted()
      const summary = { id, sequence, title, createdAt: Date.now() }
      const indexed = await this.storage.set(key(sessionId, sequence), summary)
      if (!indexed.ok) return indexed
      const saved = await this.storage.set(key(sessionId, "body", id), { sequence, body })
      if (!saved.ok) return saved
      signal?.throwIfAborted()
      const published = await this.storage.set(key(sessionId), { count: sequence }).catch(error => failure(describe(error)))
      if (!published.ok) {
        // A driver may lose the acknowledgment after publishing. The owner still excludes other writers here.
        const confirmed = await this.count(sessionId)
        if (!confirmed.ok || confirmed.data !== sequence) return published
      }
      emitSafely(this.events, { type: "notes_changed", sessionId, detail: "saved" })
      return success(summary)
    })
  }

  read(sessionId: string, id: string): Promise<Result<SessionNote | null>> {
    if (!idSchema.safeParse(id).success) return Promise.resolve(failure("笔记标识无效"))
    return this.withSession(sessionId, async () => {
      const count = await this.count(sessionId)
      return count.ok ? this.find(sessionId, id, count.data) : count
    })
  }

  /** The cursor counts published notes and stays valid when more notes are appended. */
  list(sessionId: string, options: z.infer<typeof notePageSchema> = {}): Promise<Result<SessionNotePage>> {
    const parsed = notePageSchema.safeParse(options)
    if (!parsed.success) return Promise.resolve(failure(parsed.error.message))
    const { cursor = 0, limit = 8 } = parsed.data
    return this.withSession(sessionId, async () => {
      const count = await this.count(sessionId)
      if (!count.ok) return count
      const end = Math.min(cursor + limit, count.data)
      const items: SessionNoteSummary[] = []
      for (let position = cursor; position < end; position++) {
        const row = await this.slot(sessionId, position + 1)
        if (!row.ok) return row
        if (!row.data) return failure("会话笔记目录不完整")
        items.push(row.data)
      }
      return success({ items, nextCursor: end < count.data ? end : null })
    })
  }

  removeSession(sessionId: string): Promise<Result<void>> {
    return this.withSession(sessionId, async () => {
      const headerKey = key(sessionId)
      const header = await this.get(headerKey, headerSchema)
      if (!header.ok) return header
      if (!header.data) {
        const staged = await this.slot(sessionId, 1)
        if (!staged.ok) return staged
        if (!staged.data) return success(undefined)
      }
      const count = header.data?.count ?? 0
      if (!header.data?.deleting) {
        const marked = await this.storage.set(headerKey, { count, deleting: true })
        if (!marked.ok) return marked
      }
      // Include the unpublished tail. Keep each slot until its body has been removed.
      for (let sequence = count + 1; sequence > 0; sequence--) {
        const slot = await this.slot(sessionId, sequence)
        if (!slot.ok) return slot
        if (slot.data === null) continue
        const removed = await removeIfPresent(this.storage, key(sessionId, "body", slot.data.id))
        if (!removed.ok) return removed
        const unlisted = await removeIfPresent(this.storage, key(sessionId, sequence))
        if (!unlisted.ok) return unlisted
      }
      const removed = await removeIfPresent(this.storage, headerKey)
      if (removed.ok && count > 0) emitSafely(this.events, { type: "notes_changed", sessionId, detail: "cleared" })
      return removed
    })
  }
}
