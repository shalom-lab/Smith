import { smithToolCategories } from "../../kernel/tools/categories.js"
import { failure } from "../../kernel/result.js"
import { PlanStore, planCommandSchema } from "../plan.js"
import type { ToolRegistry } from "../../kernel/tools/registry.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionOwnership } from "../../interfaces/session.js"
import type { IStorage } from "../../interfaces/storage.js"

export function registerPlanTool(registry: ToolRegistry, plans: PlanStore): Result<void>
export function registerPlanTool(registry: ToolRegistry, storage: IStorage, ownership: SessionOwnership): Result<void>
export function registerPlanTool(registry: ToolRegistry, source: PlanStore | IStorage, ownership?: SessionOwnership): Result<void> {
  if (!(source instanceof PlanStore) && !ownership) return failure("计划存储需要共享锁")
  const plans = source instanceof PlanStore ? source : new PlanStore(source, ownership!)
  return registry.registerBuiltinGroup(smithToolCategories.plan, group => group.register("plan", "阅读或更新当前任务计划。Read the execution plan or replace its steps using the last read version.",
    planCommandSchema, async (command, signal, _progress, { execution }) => {
      if (!execution?.sessionId || !execution.executionId) return failure("计划工具需要绑定到会话中的本次执行")
      return plans.execute(execution.sessionId, execution.executionId, command, signal)
    }))
}
