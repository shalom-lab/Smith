import { z } from "zod"
import { countConversationProgress } from "./progress.js"
import { failure, success } from "../core/result.js"
import { toJsonValue } from "../storage/storage.js"
import { decodeSession, storedMessageSchema } from "./codec.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage, JsonValue, StorageChange } from "../interfaces/storage.js"
import type { HistoryPage, Session } from "../interfaces/session.js"

export type SessionStorage = Pick<IStorage, "get" | "set"> & Partial<Pick<IStorage, "remove" | "coordinationId" | "applyBatch" | "keys">>
const pageSize = 32
const headKey = (sessionId: string) => "smith:session:" + sessionId
const activityPrefix = "smith:session-activity:"
const activityKey = (sessionId: string, time: number) => activityPrefix + time + ":" + sessionId
const stagingKey = (sessionId: string) => JSON.stringify(["smith:history-staging", sessionId])
const pageKey = (sessionId: string, generation: string, page: number) => JSON.stringify(["smith:history", sessionId, generation, page])
const integer = z.number().int().nonnegative()
const manifestSchema = z.object({
  generation: z.string().min(1), revision: z.string().min(1), pages: integer, callIds: z.array(z.string()),
  archivedProgress: z.object({ turns: integer, steps: integer }).optional()
})
type Manifest = z.infer<typeof manifestSchema>
const rangeSchema = z.object({ generation: z.string(), first: integer, end: integer })
type Range = z.infer<typeof rangeSchema>
const pageSchema = z.object({ history: z.array(storedMessageSchema).length(pageSize),
  messageIds: z.array(z.string().min(1)).length(pageSize) })
type Head = { state: Session; manifest?: Manifest; legacyStamp?: string }
type Cursor = { sessionId: string; manifest?: Manifest; legacyStamp?: string; offset: number }

/** Only the head publishes a checkpoint. Sealed pages are immutable and the
 * staging record identifies allocations to reclaim after a process interruption. */
export class SessionHistoryPages {
  private readonly cursors = new WeakMap<Session, Cursor>()
  constructor(private readonly storage: SessionStorage) {}

  async activityIndex(): Promise<Result<Map<string, number>>> {
    const found = await this.storage.keys!(activityPrefix)
    if (!found.ok) return found
    const times = new Map<string, number>()
    for (const key of found.data) {
      const split = key.indexOf(":", activityPrefix.length)
      const time = Number(key.slice(activityPrefix.length, split))
      if (split < 0 || !Number.isFinite(time)) continue
      const sessionId = key.slice(split + 1)
      times.set(sessionId, Math.max(time, times.get(sessionId) ?? 0))
    }
    return success(times)
  }

  /** Called under the per-head lock to backfill a pre-index checkpoint on first discovery. */
  async indexActivity(sessionId: string): Promise<Result<number | null>> {
    const head = await this.head(sessionId)
    if (!head.ok || !head.data) return head.ok ? success(null) : head
    const time = head.data.state.updatedAt ?? 0
    // A full disk may prevent migration. The checkpoint can still be listed and retried later.
    await this.storage.set(activityKey(sessionId, time), true)
    return success(time)
  }

  private publish(sessionId: string, value: JsonValue | null, old: Session | undefined, time?: number) {
    if (!this.storage.applyBatch || !this.storage.keys) {
      return value === null ? this.erase(headKey(sessionId)) : this.storage.set(headKey(sessionId), value)
    }
    const changes: StorageChange[] = [value === null ? { key: headKey(sessionId), remove: true } : { key: headKey(sessionId), value }]
    if (old && (old.updatedAt ?? 0) !== time) changes.push({ key: activityKey(sessionId, old.updatedAt ?? 0), remove: true })
    if (time !== undefined) changes.push({ key: activityKey(sessionId, time), value: true })
    return this.storage.applyBatch(changes)
  }

  private async head(sessionId: string): Promise<Result<Head | null>> {
    const raw = await this.storage.get(headKey(sessionId))
    if (!raw.ok || raw.data === null) return raw.ok ? success(null) : raw
    const value = raw.data
    if (typeof value === "object" && "historyFormat" in value) {
      if (value.historyFormat !== 1) return failure("未知的会话历史存储格式")
      if (value.deleted === true) return success(null)
      const manifest = manifestSchema.safeParse(value.manifest)
      if (!manifest.success) return failure("会话历史索引无效")
      const state = decodeSession(value.state)
      if (!state.ok) return state
      if (!state.data || state.data.history.length > pageSize ||
          state.data.messageIds?.length !== state.data.history.length) return failure("会话历史尾页无效")
      return success({ state: state.data, manifest: manifest.data })
    }
    const state = decodeSession(value)
    return state.ok && state.data ? success({ state: state.data, legacyStamp: JSON.stringify(value) }) : state.ok ? success(null) : state
  }

  async load(sessionId: string, recent: boolean): Promise<Result<Session | null>> {
    const head = await this.head(sessionId)
    if (!head.ok || !head.data) return head.ok ? success(null) : head
    const { state, manifest, legacyStamp } = head.data
    state.historyOffset = (manifest?.pages ?? 0) * pageSize
    this.cursors.set(state, { sessionId, manifest, legacyStamp, offset: state.historyOffset })
    if (!recent) {
      const all = await this.prepend(sessionId, state, Infinity)
      if (!all.ok) return all
      delete state.historyOffset
      this.cursors.delete(state)
    }
    return success(state)
  }

  private async page(sessionId: string, generation: string, index: number) {
    const raw = await this.storage.get(pageKey(sessionId, generation, index))
    if (!raw.ok) return raw
    const parsed = pageSchema.safeParse(raw.data)
    return parsed.success ? success(parsed.data) : failure("缺少会话历史页或页面数据无效")
  }

  async previous(sessionId: string, snapshot: Session, beforeOffset: number): Promise<Result<HistoryPage>> {
    const cursor = this.cursors.get(snapshot)
    if (cursor?.sessionId !== sessionId || !cursor.manifest || snapshot.historyOffset !== cursor.offset ||
        !Number.isSafeInteger(beforeOffset) || beforeOffset <= 0 || beforeOffset > cursor.offset || beforeOffset % pageSize)
      return failure("会话历史游标无效")
    const page = await this.page(sessionId, cursor.manifest.generation, beforeOffset / pageSize - 1)
    return page.ok ? success({ ...page.data, historyOffset: beforeOffset - pageSize }) : page
  }

  async prepend(sessionId: string, state: Session, pages: number): Promise<Result<void>> {
    const cursor = this.cursors.get(state)
    if (cursor?.sessionId !== sessionId || state.historyOffset !== cursor.offset) return failure("会话历史游标无效")
    if (pages !== Infinity && (!Number.isSafeInteger(pages) || pages < 1)) return failure("无效的历史页数")
    if (!state.historyOffset) return success(undefined)
    const end = state.historyOffset / pageSize
    const start = Math.max(0, end - pages)
    const history: Session["history"] = [], messageIds: string[] = []
    for (let index = start; index < end; index++) {
      const page = await this.page(sessionId, cursor.manifest!.generation, index)
      if (!page.ok) return page
      history.push(...page.data.history)
      messageIds.push(...page.data.messageIds)
    }
    state.history = history.concat(state.history)
    state.messageIds = messageIds.concat(state.messageIds ?? [])
    state.historyOffset = start * pageSize
    cursor.offset = state.historyOffset
    return success(undefined)
  }

  historyProgress(state: Session) {
    const manifest = this.cursors.get(state)?.manifest
    if (!manifest?.pages || !state.historyOffset) return countConversationProgress(state.history)
    if (!manifest.archivedProgress) return undefined
    const tail = state.history.slice(manifest.pages * pageSize - state.historyOffset)
    const recent = countConversationProgress(tail)
    return { turns: manifest.archivedProgress.turns + recent.turns, steps: manifest.archivedProgress.steps + recent.steps }
  }

  archivedCallIds(state: Session): readonly string[] { return this.cursors.get(state)?.manifest?.callIds ?? [] }

  private async erase(key: string) {
    if (!this.storage.remove) return this.storage.set(key, null)
    const removed = await this.storage.remove(key)
    if (removed.ok) return removed
    const remaining = await this.storage.get(key)
    return remaining.ok && remaining.data === null ? success(undefined) : removed
  }

  private async cleanup(sessionId: string, keep: Manifest | undefined, ranges: Range[]): Promise<Result<void>> {
    for (const range of ranges) {
      const start = Math.max(range.first, keep?.generation === range.generation ? keep.pages : 0)
      for (let index = start; index < range.end; index++) {
        const removed = await this.erase(pageKey(sessionId, range.generation, index))
        if (!removed.ok) return removed
      }
    }
    return this.erase(stagingKey(sessionId))
  }

  private async recover(sessionId: string, keep?: Manifest): Promise<Result<void>> {
    const raw = await this.storage.get(stagingKey(sessionId))
    if (!raw.ok || raw.data === null) return raw.ok ? success(undefined) : raw
    const ranges = z.array(rangeSchema).safeParse(raw.data)
    return ranges.success ? this.cleanup(sessionId, keep, ranges.data) : failure("会话历史回收记录无效")
  }

  async save(sessionId: string, state: Session, recent: boolean): Promise<Result<void>> {
    const cursor = this.cursors.get(state)
    if (cursor && (cursor.sessionId !== sessionId || state.historyOffset !== cursor.offset) || state.historyOffset && (!recent || !cursor))
      return failure("部分历史不能覆盖完整会话")
    const old = await this.head(sessionId)
    if (!old.ok) return old
    const previous = old.data?.manifest
    if (recent && ((!cursor && old.data) || (cursor && (!old.data ||
        previous?.revision !== cursor.manifest?.revision || old.data.legacyStamp !== cursor.legacyStamp))))
      return failure("会话历史已更新，请重新读取", 409)
    const recovered = await this.recover(sessionId, previous)
    if (!recovered.ok) return recovered

    const base = recent && cursor ? previous : undefined
    const { history, messageIds: existing, historyOffset = 0, ...metadata } = state
    const start = (base?.pages ?? 0) * pageSize - historyOffset
    if (start < 0 || start > (existing?.length ?? 0) || (existing?.length ?? 0) > history.length)
      return failure("会话消息标识与历史不一致")
    const messageIds = existing?.slice(start) ?? []
    if (base) {
      // Hosts importing their own identifiers use a full save. Append checkpoints
      // preserve published identifiers and allocate IDs for the new suffix here.
      const committed = old.data!.state.messageIds!
      if (messageIds.length !== committed.length || committed.some((messageId, index) => messageId !== messageIds[index]))
        return failure("增量保存必须保留已提交的消息标识，由会话仓库为新增消息分配标识")
    }
    if (new Set(messageIds).size !== messageIds.length) return failure("会话消息标识重复")
    while (messageIds.length < history.length - start) messageIds.push(crypto.randomUUID())
    const updatedAt = Date.now()
    const encoded = toJsonValue({ ...metadata, updatedAt, history: history.slice(start), messageIds })
    if (!encoded.ok) return encoded
    const checked = decodeSession(encoded.data)
    if (!checked.ok || !checked.data) return checked.ok ? failure("会话格式无效") : checked
    const rows = checked.data.history
    const generation = base?.generation ?? crypto.randomUUID()
    const pagesToSeal = Math.max(0, Math.ceil(rows.length / pageSize) - 1)
    const first = base?.pages ?? 0
    const pages = first + pagesToSeal
    const ranges: Range[] = []
    if (previous?.pages && !base) ranges.push({ generation: previous.generation, first: 0, end: previous.pages })
    if (pagesToSeal) ranges.push({ generation, first, end: pages })
    if (ranges.length) {
      const staged = await this.storage.set(stagingKey(sessionId), ranges)
      if (!staged.ok) return staged
    }
    const sealedCalls = [...(base?.callIds ?? [])]
    for (let i = 0; i < pagesToSeal; i++) {
      const from = i * pageSize
      const page = rows.slice(from, from + pageSize)
      for (const row of page) if (row.role === "assistant" && row.calls)
        for (const call of row.calls) sealedCalls.push(call.id)
      const data = toJsonValue({ history: page, messageIds: messageIds.slice(from, from + pageSize) })
      if (!data.ok) return data
      const wrote = await this.storage.set(pageKey(sessionId, generation, first + i), data.data)
      if (!wrote.ok) return wrote
    }
    const tail = pagesToSeal * pageSize
    const archivedProgress = base?.pages ? base.archivedProgress : { turns: 0, steps: 0 }
    if (archivedProgress && tail) {
      const added = countConversationProgress(rows.slice(0, tail))
      archivedProgress.turns += added.turns
      archivedProgress.steps += added.steps
    }
    const manifest = { generation, pages, revision: crypto.randomUUID(), callIds: sealedCalls,
      ...(archivedProgress && { archivedProgress }) }
    const snapshot = toJsonValue({ historyFormat: 1, manifest,
      state: { ...metadata, updatedAt, history: rows.slice(tail), messageIds: messageIds.slice(tail) } })
    if (!snapshot.ok) return snapshot
    const committed = await this.publish(sessionId, snapshot.data, old.data?.state, updatedAt)
    if (!committed.ok) return committed
    if (!existing || !start) state.messageIds = messageIds
    else for (let i = existing.length - start; i < messageIds.length; i++) existing.push(messageIds[i])
    state.updatedAt = updatedAt
    if (recent) {
      state.historyOffset = historyOffset
      this.cursors.set(state, { sessionId, manifest, offset: historyOffset })
    } else {
      this.cursors.delete(state)
      delete state.historyOffset
    }
    // The head is committed. A cleanup failure is retried before the next mutation.
    if (ranges.length) await this.cleanup(sessionId, manifest, ranges)
    return success(undefined)
  }

  async remove(sessionId: string): Promise<Result<void>> {
    const head = await this.head(sessionId)
    if (!head.ok) return head
    const manifest = head.data?.manifest
    const recovered = await this.recover(sessionId, manifest)
    if (!recovered.ok) return recovered
    if (manifest?.pages) {
      const ranges = [{ generation: manifest.generation, first: 0, end: manifest.pages }]
      const staged = await this.storage.set(stagingKey(sessionId), ranges)
      if (!staged.ok) return staged
      // After publication a reader sees a deleted session even if reclamation was interrupted.
      const switched = await this.publish(sessionId, { historyFormat: 1, deleted: true }, head.data?.state)
      if (!switched.ok) return switched
      const cleaned = await this.cleanup(sessionId, undefined, ranges)
      if (!cleaned.ok) return cleaned
    }
    return this.publish(sessionId, null, head.data?.state)
  }
}
