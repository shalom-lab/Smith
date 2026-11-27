import { z } from "zod"
import { failure, success, type Result } from "../core/result.js"
import type { SessionOwnership } from "../session/ownership.js"
import type { IStorage } from "../storage/storage.js"
import type { ToolRegistry } from "./registry.js"

const stepsSchema = z.array(z.strictObject({
  description: z.string().trim().min(1), status: z.enum(["pending", "in_progress", "completed"])
}))
const planSchema = z.strictObject({ version: z.number().int().nonnegative(), steps: stepsSchema })
const commandSchema = z.strictObject({
  action: z.enum(["read", "replace"]), expectedVersion: z.number().int().nonnegative().optional(), steps: stepsSchema.optional()
})
export type PlanSnapshot = z.infer<typeof planSchema>

/** Share one storage and ownership mechanism between every writer to the same plans. */
export function registerPlanTool(registry: ToolRegistry, storage: IStorage, ownership: SessionOwnership): Result<void> {
  return registry.register("plan", "Read the current execution plan or replace its steps using the last read version.",
    commandSchema, async (command, signal, _progress, { execution }) => {
      if (!execution?.sessionId || !execution.executionId) return failure("计划工具需要绑定到会话中的本次执行")
      if (command.action === "read" && (command.expectedVersion !== undefined || command.steps !== undefined)) {
        return failure("读取计划仅需提供 action")
      }
      const key = JSON.stringify(["smith:plan", execution.sessionId, execution.executionId])
      return ownership.runExclusive<PlanSnapshot>(key, async () => {
        signal.throwIfAborted()
        const loaded = await storage.get(key)
        if (!loaded.ok) return loaded
        const parsed = planSchema.safeParse(loaded.data ?? { version: 0, steps: [] })
        if (!parsed.success) return failure("已有计划数据无效")
        const current = parsed.data
        if (command.action === "read") return success(current)
        if (command.steps === undefined || command.expectedVersion === undefined) return failure("修改计划需要提供步骤和预期版本")
        if (command.expectedVersion !== current.version) return failure("计划版本已变化，请重新读取", 409)
        const updated = { version: current.version + 1, steps: command.steps }
        signal.throwIfAborted()
        const saved = await storage.set(key, updated)
        return saved.ok ? success(updated) : saved
      })
    })
}
