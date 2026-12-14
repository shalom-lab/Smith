import { z } from "zod"
import { describe, failure, success } from "../core/result.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage } from "../interfaces/storage.js"
import {
  type InputRoute, inputQueueEntrySchema, type InputQueueEntry, type SessionInputQueue, type SessionOwnership
} from "../interfaces/session.js"

export { expectedModelSchema, type InputRoute, type InputQueueEntry } from "../interfaces/session.js"

export function sameInputRoute(actual: InputRoute | undefined, expected: InputRoute | undefined): boolean {
  return !expected || (!!actual && actual.providerId === expected.providerId && actual.modelName === expected.modelName &&
    (expected.routeKey === undefined || expected.routeKey === actual.routeKey))
}
const storedInputs = z.array(inputQueueEntrySchema)

/** 用宿主存储保存每个会话的输入。队列使用独立的锁，模型运行期间仍可提交消息。 */
export class StoredSessionInputQueue implements SessionInputQueue {
  constructor(private readonly storage: Pick<IStorage, "get" | "set"> & Partial<Pick<IStorage, "remove">>,
    private readonly owner: SessionOwnership) {}

  // 已保存的输入和跨窗口的队列锁共用这个稳定的键。
  private key(id: string) { return "smith:inbox:" + id }

  private async stored(id: string): Promise<Result<InputQueueEntry[] | null>> {
    try {
      const result = await this.storage.get(this.key(id))
      if (!result.ok) return result
      if (result.data === null) return success(null)
      const parsed = storedInputs.safeParse(result.data)
      return parsed.success ? success(parsed.data) : failure("会话输入队列格式无效")
    } catch (error) { return failure(describe(error)) }
  }

  async read(id: string): Promise<Result<InputQueueEntry[]>> {
    const items = await this.stored(id)
    return items.ok ? success(items.data ?? []) : items
  }

  updatePending(id: string, inputId: string, change: Parameters<SessionInputQueue["updatePending"]>[2]) {
    return this.owner.runExclusive(this.key(id), async () => {
      const read = await this.read(id)
      if (!read.ok) return read
      const index = read.data.findIndex(item => item.id === inputId && item.taskId === null)
      if (index < 0) return success(false)
      const entry = read.data[index]
      const changed = await change(entry)
      if (!changed.ok) return changed
      if (changed.data === null) read.data.splice(index, 1)
      else read.data[index] = { ...entry, text: changed.data.text, taskId: changed.data.taskId }
      const saved = await this.storage.set(this.key(id), read.data)
      return saved.ok ? success(true) : saved
    })
  }

  private update(id: string, change: (items: InputQueueEntry[]) => InputQueueEntry[], validate?: () => Promise<Result<void>>) {
    return this.owner.runExclusive(this.key(id), async () => {
      if (validate) {
        const valid = await validate()
        if (!valid.ok) return valid
      }
      const result = await this.read(id)
      if (!result.ok) return result
      const changed = change(result.data)
      return changed === result.data ? success(undefined) : this.storage.set(this.key(id), changed)
    })
  }

  append(id: string, text: string, taskId: string | null, validate?: () => Promise<Result<void>>) {
    return this.update(id, items => [...items, { id: crypto.randomUUID(), text, taskId }], validate)
  }

  appendRouted(id: string, text: string, taskId: string | null, expectedModel: InputRoute, validate?: () => Promise<Result<void>>) {
    const { providerId, modelName, routeKey } = expectedModel
    const route = { providerId, modelName, ...(routeKey !== undefined && { routeKey }) }
    return this.update(id, items => [...items, { id: crypto.randomUUID(), text, taskId, expectedModel: route }], validate)
  }

  /** Commit independent queued turns together, preserving their submission order. */
  appendBatch(id: string, texts: readonly string[], expectedModel?: InputRoute, validate?: () => Promise<Result<void>>) {
    return this.appendEntries(id, texts, null, false, expectedModel, validate)
  }

  appendPlan(id: string, texts: readonly string[], taskId: string | null, expectedModel?: InputRoute, validate?: () => Promise<Result<void>>) {
    return this.appendEntries(id, texts, taskId, true, expectedModel, validate)
  }

  private appendEntries(id: string, texts: readonly string[], taskId: string | null, plan: boolean,
    expectedModel?: InputRoute, validate?: () => Promise<Result<void>>) {
    if (!Array.isArray(texts) || !texts.length) return Promise.resolve(failure("排队输入需要非空文本"))
    const entries: InputQueueEntry[] = []
    const route = expectedModel && { providerId: expectedModel.providerId, modelName: expectedModel.modelName,
      ...(expectedModel.routeKey !== undefined && { routeKey: expectedModel.routeKey }) }
    for (const text of texts) {
      if (typeof text !== "string" || !text.trim()) return Promise.resolve(failure("排队输入需要非空文本"))
      entries.push({ id: crypto.randomUUID(), text, taskId, ...(plan && { mode: "plan" as const }), ...(route && { expectedModel: route }) })
    }
    return this.update(id, items => items.concat(entries), validate)
  }

  defer(id: string, receipts: readonly string[]) {
    const deferred = new Set(receipts)
    if (!deferred.size) return Promise.resolve(success(undefined))
    return this.update(id, items => {
      const changed = items.map(item => item.taskId !== null && deferred.has(item.id) ? { ...item, taskId: null } : item)
      return changed.some((item, index) => item !== items[index]) ? changed : items
    })
  }

  finish(id: string, taskId: string | undefined, commit: () => Promise<Result<void>>, route?: InputRoute): Promise<Result<boolean>> {
    return this.owner.runExclusive<boolean>(this.key(id), async () => {
      const read = await this.read(id)
      if (!read.ok) return read
      const queued = read.data.map(item => item.taskId === taskId && !sameInputRoute(route, item.expectedModel)
        ? { ...item, taskId: null } : item)
      if (queued.some((item, index) => item !== read.data[index])) {
        const deferred = await this.storage.set(this.key(id), queued)
        if (!deferred.ok) return deferred
      }
      if (queued.some(item => item.taskId === taskId)) return success(false)
      const saved = await commit()
      return saved.ok ? success(true) : saved
    })
  }

  acknowledge(id: string, ids: readonly string[]) {
    const consumed = new Set(ids)
    if (!consumed.size) return Promise.resolve(success(undefined))
    return this.update(id, items => {
      const remaining = items.filter(item => !consumed.has(item.id))
      return remaining.length === items.length ? items : remaining
    })
  }

  interrupt(id: string, taskId: string | undefined, commit: (inputs: InputQueueEntry[]) => Promise<Result<void>>) {
    return this.owner.runExclusive(this.key(id), async () => {
      const items = await this.read(id)
      if (!items.ok) return items
      const accepted = items.data.filter(item => item.taskId === taskId)
      // Only an actual matching model request may accept routed text into history.
      const saved = await commit(accepted.filter(item => !item.expectedModel))
      if (!saved.ok || !accepted.length) return saved
      return this.storage.set(this.key(id), items.data.flatMap(item => item.taskId !== taskId ? [item]
        : item.expectedModel ? [{ ...item, taskId: null }] : []))
    })
  }

  /** Called with the session lock held. Never remove input that another writer just accepted. */
  removeSession(id: string, consumed: readonly string[], removeSnapshot: () => Promise<Result<void>>) {
    return this.owner.runExclusive(this.key(id), async () => {
      const items = await this.stored(id)
      if (!items.ok) return items
      if (items.data?.some(item => item.taskId === null && !consumed.includes(item.id)))
        return failure("会话仍有排队输入，请先处理队列")
      if (items.data !== null) {
        const key = this.key(id)
        const cleared = this.storage.remove ? await this.storage.remove(key) : await this.storage.set(key, null)
        if (!cleared.ok) return cleared
      }
      return removeSnapshot()
    })
  }
}
