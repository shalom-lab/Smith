import { smithToolCategories } from "../../kernel/tools/categories.js"
import { z } from "zod"
import { failure, success } from "../../kernel/result.js"
import { removeIfPresent } from "../../kernel/storage/remove.js"
import type { ToolRegistry } from "../../kernel/tools/registry.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionOwnership } from "../../interfaces/session.js"
import type { IStorage } from "../../interfaces/storage.js"
import { planStepsSchema, type PlanSnapshot, planSchema } from "../../interfaces/tools.js"

export type { PlanSnapshot } from "../../interfaces/tools.js"

const commandSchema = z.strictObject({
  action: z.enum(["read", "replace"]), expectedVersion: z.number().int().nonnegative().optional(), steps: planStepsSchema.optional()
})
const planKey = (sessionId: string, executionId: string) => JSON.stringify(["smith:plan", sessionId, executionId])
const indexKey = (sessionId: string) => JSON.stringify(["smith:plan-index", sessionId])

/** Owns per-execution plans and cleanup, including the original per-execution storage keys. */
export class PlanStore {
  constructor(private readonly storage: IStorage, private readonly ownership: SessionOwnership) {}

  private async index(sessionId: string) {
    const value = await this.storage.get(indexKey(sessionId))
    if (!value.ok) return value
    const index = z.array(z.string()).safeParse(value.data ?? [])
    return index.success ? success(index.data) : failure("计划目录格式无效")
  }

  async execute(sessionId: string, executionId: string, input: z.infer<typeof commandSchema>, signal: AbortSignal) {
    const checked = commandSchema.safeParse(input)
    if (!checked.success) return failure("计划命令格式无效", 400)
    const command = checked.data
    const key = planKey(sessionId, executionId)
    return this.ownership.runExclusive<PlanSnapshot>(indexKey(sessionId), async () => {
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
        if (!ids.data.includes(executionId)) {
          const indexed = await this.storage.set(indexKey(sessionId), [...ids.data, executionId])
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
    return this.ownership.runExclusive(indexKey(sessionId), async () => {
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

export function registerPlanTool(registry: ToolRegistry, plans: PlanStore): Result<void>
export function registerPlanTool(registry: ToolRegistry, storage: IStorage, ownership: SessionOwnership): Result<void>
export function registerPlanTool(registry: ToolRegistry, source: PlanStore | IStorage, ownership?: SessionOwnership): Result<void> {
  if (!(source instanceof PlanStore) && !ownership) return failure("计划存储需要共享锁")
  const plans = source instanceof PlanStore ? source : new PlanStore(source, ownership!)
  return registry.registerBuiltinGroup(smithToolCategories.plan, group => group.register("plan", "阅读或更新当前任务计划。Read the execution plan or replace its steps using the last read version.",
    commandSchema, async (command, signal, _progress, { execution }) => {
      if (!execution?.sessionId || !execution.executionId) return failure("计划工具需要绑定到会话中的本次执行")
      return plans.execute(execution.sessionId, execution.executionId, command, signal)
    }))
}
