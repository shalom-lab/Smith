import type { z } from "zod"
import { smithToolCategories } from "../../kernel/tools/categories.js"
import { planCommandSchema, type PlanStore } from "../plan.js"
import type { ToolDefinition } from "../../interfaces/tools.js"

/** plan 按版本号替换步骤，重复提交同一版本的替换会被拒绝，效果与提交一次相同。 */
export function planTool(plans: PlanStore): ToolDefinition<z.output<typeof planCommandSchema>> {
  return {
    name: "plan", planSafe: true, category: smithToolCategories.plan, idempotent: true, inputSchema: planCommandSchema,
    description: "阅读或更新当前任务计划。Read the execution plan or replace its steps using the last read version.",
    execute: (command, { task, signal }) => plans.execute(task.sessionId, task.taskId, command, signal)
  }
}
