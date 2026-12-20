import { agentInputSchema, type AgentInput } from "../interfaces/model.js"
import { storedSelection } from "../storage/model-selection.js"
import { z } from "zod"
import { describe, failure, success } from "../core/result.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage } from "../interfaces/storage.js"
import {
  type AgentMode, type InputRoute, inputQueueEntrySchema, type InputQueueEntry, type SessionInputQueue, type SessionOwnership
} from "../interfaces/session.js"

export { expectedModelSchema, type InputRoute, type InputQueueEntry } from "../interfaces/session.js"

export function sameInputRoute(actual: InputRoute | undefined, expected: InputRoute | undefined): boolean {
  return !expected || (!!actual && actual.providerId === expected.providerId && actual.modelId === expected.modelId &&
    (expected.routeKey === undefined || expected.routeKey === actual.routeKey))
}
const storedInputs = z.array(inputQueueEntrySchema.extend({
  expectedModel: z.preprocess(storedSelection, inputQueueEntrySchema.shape.expectedModel)
}))

/** 用宿主存储保存每个会话的输入。队列使用独立的锁，模型运行期间仍可提交消息。 */
export class StoredSessionInputQueue implements SessionInputQueue {
  constructor(private readonly storage: Pick<IStorage, "get" | "set"> & Partial<Pick<IStorage, "remove">>,
    private readonly owner: SessionOwnership) {}

  // 已保存的输入和跨窗口的队列锁共用这个稳定的键。
  private key(sessionId: string) { return "smith:inbox:" + sessionId }

  private async stored(sessionId: string): Promise<Result<InputQueueEntry[] | null>> {
    try {
      const result = await this.storage.get(this.key(sessionId))
      if (!result.ok) return result
      if (result.data === null) return success(null)
      const parsed = storedInputs.safeParse(result.data)
      return parsed.success ? success(parsed.data) : failure("会话输入队列格式无效")
    } catch (error) { return failure(describe(error)) }
  }

  async read(sessionId: string): Promise<Result<InputQueueEntry[]>> {
    const items = await this.stored(sessionId)
    return items.ok ? success(items.data ?? []) : items
  }

  updatePending(sessionId: string, inputId: string, change: Parameters<SessionInputQueue["updatePending"]>[2]) {
    return this.owner.runExclusive(this.key(sessionId), async () => {
      const read = await this.read(sessionId)
      if (!read.ok) return read
      const index = read.data.findIndex(item => item.id === inputId && item.taskId === null)
      if (index < 0) return success(false)
      const entry = read.data[index]
      const changed = await change(entry)
      if (!changed.ok) return changed
      if (changed.data === null) read.data.splice(index, 1)
      else {
        const { text, taskId } = changed.data
        if (typeof text !== "string" || (!text.trim() && !entry.images)) return failure("排队输入需要非空文本", 400)
        read.data[index] = { ...entry, text, taskId }
      }
      const saved = await this.storage.set(this.key(sessionId), read.data)
      return saved.ok ? success(true) : saved
    })
  }

  private update(sessionId: string, change: (items: InputQueueEntry[]) => InputQueueEntry[], validate?: () => Promise<Result<void>>) {
    return this.owner.runExclusive(this.key(sessionId), async () => {
      if (validate) {
        const valid = await validate()
        if (!valid.ok) return valid
      }
      const result = await this.read(sessionId)
      if (!result.ok) return result
      const changed = change(result.data)
      return changed === result.data ? success(undefined) : this.storage.set(this.key(sessionId), changed)
    })
  }

  append(sessionId: string, text: string, taskId: string | null, validate?: () => Promise<Result<void>>) {
    return this.appendEntries(sessionId, [text], taskId, false, undefined, validate)
  }

  appendRouted(sessionId: string, text: string, taskId: string | null, expectedModel: InputRoute, validate?: () => Promise<Result<void>>) {
    return this.appendEntries(sessionId, [text], taskId, false, expectedModel, validate)
  }

  /** Commit independent queued turns together, preserving their submission order. */
  appendBatch(sessionId: string, texts: readonly string[], expectedModel?: InputRoute, validate?: () => Promise<Result<void>>) {
    return this.appendEntries(sessionId, texts, null, false, expectedModel, validate)
  }

  appendPlan(sessionId: string, texts: readonly string[], taskId: string | null, expectedModel?: InputRoute, validate?: () => Promise<Result<void>>) {
    return this.appendEntries(sessionId, texts, taskId, true, expectedModel, validate)
  }

  appendInputs(sessionId: string, inputs: readonly AgentInput[], taskId: string | null, mode: AgentMode,
    expectedModel?: InputRoute, validate?: () => Promise<Result<void>>) {
    return this.appendEntries(sessionId, inputs, taskId, mode === "plan", expectedModel, validate)
  }

  private appendEntries(sessionId: string, texts: readonly AgentInput[], taskId: string | null, plan: boolean,
    expectedModel?: InputRoute, validate?: () => Promise<Result<void>>) {
    if (!Array.isArray(texts) || !texts.length) return Promise.resolve(failure("排队输入需要非空文本"))
    const entries: InputQueueEntry[] = []
    const route = expectedModel && { providerId: expectedModel.providerId, modelId: expectedModel.modelId,
      ...(expectedModel.routeKey !== undefined && { routeKey: expectedModel.routeKey }) }
    for (const input of texts) {
      const parsed = agentInputSchema.safeParse(input)
      if (!parsed.success) return Promise.resolve(failure("排队输入需要非空文本或有效图片", 400))
      const item = typeof parsed.data === "string" ? { text: parsed.data } : parsed.data
      entries.push({ id: crypto.randomUUID(), ...item, taskId, ...(plan && { mode: "plan" as const }), ...(route && { expectedModel: route }) })
    }
    return this.update(sessionId, items => items.concat(entries), validate)
  }

  defer(sessionId: string, inputIds: readonly string[]) {
    const deferred = new Set(inputIds)
    if (!deferred.size) return Promise.resolve(success(undefined))
    return this.update(sessionId, items => {
      const changed = items.map(item => item.taskId !== null && deferred.has(item.id) ? { ...item, taskId: null } : item)
      return changed.some((item, index) => item !== items[index]) ? changed : items
    })
  }

  finish(sessionId: string, taskId: string | undefined, commit: () => Promise<Result<void>>, route?: InputRoute): Promise<Result<boolean>> {
    return this.owner.runExclusive<boolean>(this.key(sessionId), async () => {
      const read = await this.read(sessionId)
      if (!read.ok) return read
      const queued = read.data.map(item => item.taskId === taskId && !sameInputRoute(route, item.expectedModel)
        ? { ...item, taskId: null } : item)
      if (queued.some((item, index) => item !== read.data[index])) {
        const deferred = await this.storage.set(this.key(sessionId), queued)
        if (!deferred.ok) return deferred
      }
      if (queued.some(item => item.taskId === taskId)) return success(false)
      const saved = await commit()
      return saved.ok ? success(true) : saved
    })
  }

  acknowledge(sessionId: string, inputIds: readonly string[]) {
    const consumed = new Set(inputIds)
    if (!consumed.size) return Promise.resolve(success(undefined))
    return this.update(sessionId, items => {
      const remaining = items.filter(item => !consumed.has(item.id))
      return remaining.length === items.length ? items : remaining
    })
  }

  interrupt(sessionId: string, taskId: string | undefined, commit: (inputs: InputQueueEntry[]) => Promise<Result<void>>) {
    return this.owner.runExclusive(this.key(sessionId), async () => {
      const items = await this.read(sessionId)
      if (!items.ok) return items
      const accepted = items.data.filter(item => item.taskId === taskId)
      // Only an actual matching model request may accept routed text into history.
      const saved = await commit(accepted.filter(item => !item.expectedModel))
      if (!saved.ok || !accepted.length) return saved
      return this.storage.set(this.key(sessionId), items.data.flatMap(item => item.taskId !== taskId ? [item]
        : item.expectedModel ? [{ ...item, taskId: null }] : []))
    })
  }

  /** Called with the session lock held. Never remove input that another writer just accepted. */
  removeSession(sessionId: string, consumedInputIds: readonly string[], removeSnapshot: () => Promise<Result<void>>) {
    return this.owner.runExclusive(this.key(sessionId), async () => {
      const items = await this.stored(sessionId)
      if (!items.ok) return items
      if (items.data?.some(item => item.taskId === null && !consumedInputIds.includes(item.id)))
        return failure("会话仍有排队输入，请先处理队列")
      if (items.data !== null) {
        const key = this.key(sessionId)
        const cleared = this.storage.remove ? await this.storage.remove(key) : await this.storage.set(key, null)
        if (!cleared.ok) return cleared
      }
      return removeSnapshot()
    })
  }
}
