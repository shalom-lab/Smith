import { z } from "zod"
import { describe, failure, success, type Result } from "../core/result.js"
import type { IStorage } from "../storage/storage.js"
import type { SessionOwnership } from "./ownership.js"

export const expectedModelSchema = z.object({ providerId: z.string(), modelName: z.string(), routeKey: z.string().optional() })
export type InputRoute = z.infer<typeof expectedModelSchema>
export function sameInputRoute(actual: InputRoute | undefined, expected: InputRoute | undefined): boolean {
  return !expected || (!!actual && actual.providerId === expected.providerId && actual.modelName === expected.modelName &&
    (expected.routeKey === undefined || expected.routeKey === actual.routeKey))
}
const input = z.object({ id: z.string(), text: z.string(), taskId: z.string().nullable(), expectedModel: expectedModelSchema.optional() })
export type InboxInput = z.infer<typeof input>

/** A separate lock lets a host submit input while a model request holds the session lock. */
export class SessionInbox {
  constructor(private readonly storage: Pick<IStorage, "get" | "set"> & Partial<Pick<IStorage, "remove">>,
    private readonly owner: SessionOwnership) {}

  private key(id: string) { return "smith:inbox:" + id }

  private async stored(id: string): Promise<Result<InboxInput[] | null>> {
    try {
      const result = await this.storage.get(this.key(id))
      if (!result.ok) return result
      if (result.data === null) return success(null)
      const parsed = z.array(input).safeParse(result.data)
      return parsed.success ? success(parsed.data) : failure("会话收件箱格式无效")
    } catch (error) { return failure(describe(error)) }
  }

  async read(id: string): Promise<Result<InboxInput[]>> {
    const items = await this.stored(id)
    return items.ok ? success(items.data ?? []) : items
  }

  private update(id: string, change: (items: InboxInput[]) => InboxInput[], validate?: () => Promise<Result<void>>) {
    return this.owner.runExclusive(this.key(id), async () => {
      if (validate) {
        const valid = await validate()
        if (!valid.ok) return valid
      }
      const result = await this.read(id)
      return result.ok ? this.storage.set(this.key(id), change(result.data)) : result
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

  defer(id: string, receipts: readonly string[]) {
    const deferred = new Set(receipts)
    return this.update(id, items => items.map(item => deferred.has(item.id) ? { ...item, taskId: null } : item))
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
    return this.update(id, items => items.filter(item => !consumed.has(item.id)))
  }

  interrupt(id: string, taskId: string | undefined, commit: (inputs: InboxInput[]) => Promise<Result<void>>) {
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
