import { z } from "zod"
import { failure, success } from "../kernel/result.js"
import { removeIfPresent } from "../kernel/storage/remove.js"
import type { Result } from "../interfaces/result.js"
import type { SessionLock } from "../interfaces/persistence.js"
import type { IStorage } from "../interfaces/storage.js"
import { planStepsSchema, type PlanSnapshot, planSchema } from "../interfaces/session.js"

export type { PlanSnapshot } from "../interfaces/session.js"

export const planCommandSchema = z.strictObject({
  action: z.enum(["read", "replace"]), expectedVersion: z.number().int().nonnegative().optional(), steps: planStepsSchema.optional()
})
const planKey = (sessionId: string, taskId: string) => JSON.stringify(["smith:plan", sessionId, taskId])
const indexKey = (sessionId: string) => JSON.stringify(["smith:plan-index", sessionId])

/** Owns per-execution plans and cleanup, including the original per-execution storage keys. */
export class PlanStore {
  constructor(private readonly storage: IStorage, private readonly lock: SessionLock) {}

  private async index(sessionId: string) {
    const value = await this.storage.get(indexKey(sessionId))
    if (!value.ok) return value
    const index = z.array(z.string()).safeParse(value.data ?? [])
    return index.success ? success(index.data) : failure("计划目录格式无效")
  }

  async execute(sessionId: string, taskId: string, input: z.infer<typeof planCommandSchema>, signal: AbortSignal) {
    if (typeof sessionId !== "string" || !sessionId.trim() || typeof taskId !== "string" || !taskId.trim()) return failure("计划需要会话和任务标识", 400)
    const checked = planCommandSchema.safeParse(input)
    if (!checked.success) return failure("计划命令格式无效", 400)
    const command = checked.data
    const key = planKey(sessionId, taskId)
    return this.lock.run<PlanSnapshot>(indexKey(sessionId), async () => {
      signal.throwIfAborted()
      const loaded = await this.storage.get(key)
      if (!loaded.ok) return loaded
      const parsed = planSchema.safeParse(loaded.data ?? { version: 0, steps: [] })
      if (!parsed.success) return failure("已有计划数据无效")
      if (command.action === "read") return command.expectedVersion === undefined && command.steps === undefined
        ? success(parsed.data) : failure("读取计划仅需提供 action")
      if (command.steps === undefined || command.expectedVersion === undefined) return failure("修改计划需要提供步骤和预期版本")
      if (command.expectedVersion !== parsed.data.version) return failure("计划版本已变化，请重新读取", 409)
      if (!this.storage.keys) {
        const ids = await this.index(sessionId)
        if (!ids.ok) return ids
        if (!ids.data.includes(taskId)) {
          const indexed = await this.storage.set(indexKey(sessionId), [...ids.data, taskId])
          if (!indexed.ok) return indexed
        }
      }
      signal.throwIfAborted()
      const updated = { version: parsed.data.version + 1, steps: command.steps }
      const saved = await this.storage.set(key, updated)
      return saved.ok ? success(updated) : saved
    })
  }

  removeSession(sessionId: string, lastExecution?: string): Promise<Result<void>> {
    return this.lock.run(indexKey(sessionId), async () => {
      const ids = await this.index(sessionId)
      if (!ids.ok) return ids
      const keys = new Set(ids.data.map(id => planKey(sessionId, id)))
      if (lastExecution) keys.add(planKey(sessionId, lastExecution))
      if (this.storage.keys) {
        const prefix = JSON.stringify(["smith:plan", sessionId]).slice(0, -1) + ","
        const existing = await this.storage.keys(prefix)
        if (!existing.ok) return existing
        for (const key of existing.data) keys.add(key)
      }
      for (const key of keys) {
        const removed = await removeIfPresent(this.storage, key)
        if (!removed.ok) return removed
      }
      return removeIfPresent(this.storage, indexKey(sessionId))
    })
  }

}
