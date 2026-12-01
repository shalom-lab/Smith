import { z } from "zod"
import type { EventBus } from "../core/events.js"
import { describe, failure, success, type Result } from "../core/result.js"
import type { SessionOwnership } from "../session/ownership.js"
import { storageOwner } from "../storage/coordination.js"
import { toJsonValue, type IStorage, type JsonValue } from "../storage/storage.js"
import { redactData, redactText } from "./redact.js"

const entrySchema = z.strictObject({
  id: z.string().min(1), timestamp: z.number().int().nonnegative(),
  level: z.enum(["debug", "info", "warn", "error"]), message: z.string(),
  traceId: z.string().min(1), subTraceId: z.string().optional(), sessionId: z.string().optional(),
  agentId: z.string().optional(), callId: z.string().optional(),
  // A storage read or toJsonValue has already validated the entire JSON tree.
  data: z.custom<JsonValue>().optional()
})
export type LogEntry = z.infer<typeof entrySchema>
export type LogLevel = LogEntry["level"]
export type LogContext = Omit<LogEntry, "id" | "timestamp" | "message" | "level"> & { timestamp?: number }
export type LogFilter = Partial<Pick<LogEntry, "sessionId" | "traceId" | "subTraceId" | "level">>
export interface LogPage { entries: LogEntry[]; nextCursor: number | null }

export interface Logger {
  log(level: LogLevel, message: string, context: LogContext): void | Promise<Result<void>>
}
export interface LogStore {
  append(entry: LogEntry): Promise<Result<void>>
  list(filter?: LogFilter): Promise<Result<LogEntry[]>>
  listPage?(filter?: LogFilter, cursor?: number, limit?: number): Promise<Result<LogPage>>
  retainPages?(keepPages: number): Promise<Result<void>>
  exportJSON(filter?: LogFilter): Promise<Result<string>>
  importJSON(text: string): Promise<Result<number>>
}

const countKey = "smith:logs:v1:count"
const pageKey = (index: number) => `smith:logs:v1:page:${index}`
const pageSize = 128
const retentionKey = "smith:logs:v1:retention"
const retentionSchema = z.strictObject({ first: z.number().int().nonnegative(), cleaned: z.number().int().nonnegative() })
const archiveSchema = z.strictObject({ version: z.literal(1), entries: z.array(entrySchema) })

function eventMessage(phase: unknown, message: string): string {
  return phase === "model_delta" || phase === "done" || phase === "output_truncated" || phase === "tool_progress" ? phase : message
}

function redactEntry(entry: LogEntry): LogEntry {
  const data = entry.data
  // Apply the policy to previously stored or imported event logs on read/export as well.
  const phase = data && typeof data === "object" && "phase" in data ? data.phase : undefined
  return { ...entry, message: redactText(eventMessage(phase, entry.message)),
    ...(entry.data !== undefined && { data: redactData(entry.data) }) }
}

/** Share an ownership implementation across hosts when they write to the same database. */
export class StoredLogs implements LogStore {
  constructor(private readonly storage: IStorage, private readonly owner: SessionOwnership = storageOwner(storage)) {}

  async append(entry: LogEntry): Promise<Result<void>> {
    const snapshot = toJsonValue(entry)
    if (!snapshot.ok) return snapshot
    const checked = entrySchema.safeParse(snapshot.data)
    if (!checked.success) return failure("日志条目格式无效")
    return this.owner.runExclusive(countKey, async () => {
      const count = await this.count()
      if (!count.ok) return count
      return this.write(count.data, [redactEntry(checked.data)])
    })
  }

  list(filter: LogFilter = {}): Promise<Result<LogEntry[]>> {
    return this.listPage(filter, 0, Number.MAX_SAFE_INTEGER).then(page =>
      page.ok ? success(page.data.entries) : page)
  }

  /** Absolute cursors survive appends and retention. A pruned cursor resumes at the oldest retained entry. */
  listPage(filter: LogFilter = {}, cursor = 0, limit = pageSize): Promise<Result<LogPage>> {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1)
      return Promise.resolve(failure("日志分页参数无效"))
    return this.owner.runExclusive(countKey, async () => {
      const count = await this.count()
      return count.ok ? this.read(count.data, filter, cursor, limit) : count
    })
  }

  /** Keep the newest N physical pages (128 entries/page). Interrupted removal can be retried. */
  retainPages(keepPages: number): Promise<Result<void>> {
    if (!Number.isSafeInteger(keepPages) || keepPages < 1) return Promise.resolve(failure("日志保留页数须为正整数"))
    return this.owner.runExclusive(countKey, async () => {
      const count = await this.count()
      if (!count.ok) return count
      const current = await this.retention()
      if (!current.ok) return current
      const { cleaned } = current.data
      const first = Math.max(current.data.first, Math.ceil(count.data / pageSize) - keepPages)
      if (first === cleaned) return success(undefined)
      if (first > current.data.first) {
        const marked = await this.storage.set(retentionKey, { first, cleaned })
        if (!marked.ok) return marked
      }
      for (let page = cleaned; page < first; page++) {
        const removed = await this.storage.remove(pageKey(page))
        if (!removed.ok) return removed
      }
      return this.storage.set(retentionKey, { first, cleaned: first })
    })
  }

  private async retention() {
    const state = await this.storage.get(retentionKey)
    if (!state.ok) return state
    const parsed = retentionSchema.safeParse(state.data ?? { first: 0, cleaned: 0 })
    return parsed.success && parsed.data.cleaned <= parsed.data.first ? success(parsed.data) : failure("日志保留范围损坏")
  }

  async exportJSON(filter?: LogFilter): Promise<Result<string>> {
    const entries = await this.list(filter)
    return entries.ok ? success(JSON.stringify({ version: 1, entries: entries.data })) : entries
  }

  async importJSON(text: string): Promise<Result<number>> {
    try {
      const json = toJsonValue(JSON.parse(text))
      if (!json.ok) return json
      const archive = archiveSchema.safeParse(json.data)
      if (!archive.success) return failure("日志归档版本或条目格式无效")
      return await this.owner.runExclusive(countKey, async () => {
        const count = await this.count()
        if (!count.ok) return count
        const existing = await this.read(count.data, {}, 0, Number.MAX_SAFE_INTEGER)
        if (!existing.ok) return existing
        const ids = new Set(existing.data.entries.map(entry => entry.id))
        const fresh = archive.data.entries.filter(entry => {
          if (ids.has(entry.id)) return false
          ids.add(entry.id)
          return true
        })
        if (!fresh.length) return success(0)
        const saved = await this.write(count.data, fresh.map(redactEntry))
        return saved.ok ? success(fresh.length) : saved
      })
    } catch (error) { return failure(describe(error)) }
  }

  private async count(): Promise<Result<number>> {
    const stored = await this.storage.get(countKey)
    if (!stored.ok) return stored
    const count = stored.data ?? 0
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
      ? success(count) : failure("日志计数损坏")
  }

  private async page(index: number, committed: number): Promise<Result<LogEntry[]>> {
    if (!committed) return success([])
    const raw = await this.storage.get(pageKey(index))
    if (!raw.ok) return raw
    if (!Array.isArray(raw.data) || raw.data.length < committed) return failure("日志分页不完整")
    const parsed = z.array(entrySchema).safeParse(raw.data.slice(0, committed))
    return parsed.success ? success(parsed.data.map(redactEntry)) : failure("日志分页格式无效")
  }

  private async read(count: number, filter: LogFilter, cursor: number, limit: number): Promise<Result<LogPage>> {
    const retention = await this.retention()
    if (!retention.ok) return retention
    const offset = Math.max(cursor, retention.data.first * pageSize)
    const entries: LogEntry[] = []
    for (let start = Math.floor(offset / pageSize) * pageSize; start < count; start += pageSize) {
      const page = await this.page(start / pageSize, Math.min(count - start, pageSize))
      if (!page.ok) return page
      for (let i = Math.max(0, offset - start); i < page.data.length; i++) {
        const entry = page.data[i]
        if ((filter.sessionId === undefined || filter.sessionId === entry.sessionId)
          && (filter.traceId === undefined || filter.traceId === entry.traceId)
          && (filter.subTraceId === undefined || filter.subTraceId === entry.subTraceId)
          && (filter.level === undefined || filter.level === entry.level)) entries.push(entry)
        if (entries.length === limit) {
          const next = start + i + 1
          return success({ entries, nextCursor: next < count ? next : null })
        }
      }
    }
    return success({ entries, nextCursor: null })
  }

  // The counter commits the batch. A failed batch leaves only an invisible tail, overwritten on retry.
  private async write(count: number, entries: LogEntry[]): Promise<Result<void>> {
    let pageIndex = Math.floor(count / pageSize)
    const tail = await this.page(pageIndex, count % pageSize)
    if (!tail.ok) return tail
    let page = tail.data
    for (let offset = 0; offset < entries.length;) {
      const chunk = entries.slice(offset, offset + pageSize - page.length)
      page.push(...chunk)
      const json = toJsonValue(page)
      if (!json.ok) return json
      const saved = await this.storage.set(pageKey(pageIndex), json.data)
      if (!saved.ok) return saved
      offset += chunk.length
      pageIndex++
      page = []
    }
    return this.storage.set(countKey, count + entries.length)
  }
}

export class DiagnosticLogger implements Logger {
  constructor(private readonly store: Pick<LogStore, "append">) {}

  async log(level: LogLevel, message: string, context: LogContext): Promise<Result<void>> {
    try {
      const { sessionId, agentId, callId, data, timestamp, traceId, subTraceId } = context
      const snapshot = data === undefined ? null : toJsonValue(data)
      if (snapshot && !snapshot.ok) return snapshot
      return await this.store.append(redactEntry({
        id: crypto.randomUUID(), timestamp: timestamp ?? Date.now(), traceId, level, message,
        ...(sessionId !== undefined && { sessionId }), ...(agentId !== undefined && { agentId }),
        ...(subTraceId !== undefined && { subTraceId }),
        ...(callId !== undefined && { callId }), ...(snapshot && { data: snapshot.data })
      }))
    } catch (error) { return failure(describe(error)) }
  }
}

/** A diagnostic subscriber observes events without interrupting their producers. */
export function attachLogger(bus: Pick<EventBus, "subscribe">, logger: Logger,
  onFailure?: (message: string) => unknown): () => void {
  return bus.subscribe((event, standard) => {
    const { agentId, sessionId, traceId, subTraceId, callId, timestamp, phase, type, content } = standard
    // A token stream may split credentials across arbitrary boundaries. The bus still serves
    // the raw stream to UI subscribers; diagnostics record the model_start/end boundary instead.
    if (phase === "model_delta") return
    const failedTool = event.type === "tool_result" && event.code !== 0
    const level = type === "error" || failedTool ? "error" : "info"
    const data: JsonValue = event.type === "tool_result" ? { phase, type, code: event.code } : { phase, type }
    try {
      const message = redactText(eventMessage(phase, content))
      const result = logger.log(level, message, { agentId, sessionId, traceId, subTraceId, callId, timestamp, data })
      if (result) return result.then(
        logged => { if (!logged.ok) return onFailure?.(logged.msg) },
        error => onFailure?.(describe(error))
      )
    } catch (error) { return onFailure?.(describe(error)) }
  })
}
