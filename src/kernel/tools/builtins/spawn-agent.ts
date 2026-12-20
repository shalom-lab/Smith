import type { z } from "zod"
import { describe, failure, success } from "../../result.js"
import { smithToolCategories } from "../categories.js"
import { spawnSchema, spawnToolSchema, type AgentReport, type SpawnRequest } from "../../../interfaces/orchestration.js"
import type { OperationOutcome, ToolContext, ToolDefinition } from "../../../interfaces/tools.js"
import type { Result } from "../../../interfaces/result.js"

export interface SpawnDelegate {
  readonly roles: readonly string[]
  spawn(request: SpawnRequest, childSessionId: string, ctx: ToolContext): Promise<Result<AgentReport>>
  outcome?(request: SpawnRequest, childSessionId: string, signal: AbortSignal): Promise<Result<OperationOutcome>>
}

/** 子会话 ID 由父调用的 operationId 推出：重试同一调用时找回同一个子会话，核实时也据此定位。 */
export function childSessionId(operationId: string, index?: number): string {
  return "agent-" + operationId + (index === undefined ? "" : "-" + index)
}

function requests(args: { tasks?: SpawnRequest[] } & Partial<SpawnRequest>): Result<SpawnRequest[] | SpawnRequest> {
  if (args.tasks) return Object.keys(args).length === 1 ? success(args.tasks) : failure("请提交单项任务或一组 tasks", 400)
  const single = spawnSchema.safeParse(args)
  return single.success ? success(single.data) : failure("单项任务需要 role 和 task", 400)
}

export function spawnAgentTool(delegate: SpawnDelegate): ToolDefinition<z.output<typeof spawnToolSchema>> {
  const runChild = async (request: SpawnRequest, id: string, ctx: ToolContext): Promise<Result<AgentReport>> => {
    if (!delegate.roles.includes(request.role)) return failure("该角色不在本次委派范围内：" + request.role, 403)
    try { return await delegate.spawn(request, id, ctx) }
    catch (error) { return failure("spawn_agent 委派失败：" + describe(error)) }
  }
  return {
    name: "spawn_agent", category: smithToolCategories.delegation, inputSchema: spawnToolSchema,
    description: "Delegate one task (role, task) or parallel tasks (tasks array). Roles: " + delegate.roles.join(", "),
    async execute(args, ctx): Promise<Result<unknown>> {
      const parsed = requests(args)
      if (!parsed.ok) return parsed
      if (!Array.isArray(parsed.data)) return runChild(parsed.data, childSessionId(ctx.operationId), ctx)
      return success(await Promise.all(parsed.data.map((request, index) => runChild(request, childSessionId(ctx.operationId, index), ctx))))
    },
    async checkOutcome(args, ctx): Promise<Result<OperationOutcome>> {
      const parsed = requests(args)
      if (!parsed.ok) return parsed
      if (!delegate.outcome) return success({ status: "unknown" })
      if (!Array.isArray(parsed.data)) return delegate.outcome(parsed.data, childSessionId(ctx.operationId), ctx.signal)
      const checks = await Promise.all(parsed.data.map((request, index) =>
        delegate.outcome!(request, childSessionId(ctx.operationId, index), ctx.signal)))
      const outcomes: OperationOutcome[] = []
      for (const check of checks) { if (!check.ok) return check; outcomes.push(check.data) }
      if (outcomes.every(outcome => outcome.status === "completed"))
        return success({ status: "completed", result: success(outcomes.map(outcome => outcome.status === "completed" ? outcome.result : null)) })
      return success({ status: outcomes.every(outcome => outcome.status === "not_completed") ? "not_completed" : "unknown" })
    }
  }
}
