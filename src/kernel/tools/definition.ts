import { z } from "zod"
import { describe, failure, success } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import type { ToolSpec } from "../../interfaces/model.js"
import { canonicalJson } from "./approval.js"
import { TOOL_ERRORS, type ApprovableTool, type DirectTool, type ToolDefinition } from "../../interfaces/tools.js"

const toolName = /^[A-Za-z0-9_-]{1,64}$/

/** 让 TypeScript 从 input 推出 args 的类型，再以统一类型放进目录。 */
export function defineTool<A, R>(def: ToolDefinition<A, R>): ToolDefinition {
  return def as unknown as ToolDefinition
}

/** Confirm an exact invocation. Resource-dependent approvals still need their own prepare/commit pair. */
export function confirmInvocation<A, R>(tool: DirectTool<A, R>): ToolDefinition {
  const { run, ...meta } = tool
  return defineTool<A, R>({
    ...meta,
    async prepare(args) {
      const token = canonicalJson(args)
      return success({ token, preview: tool.name + " " + token })
    },
    async commit(args, token, ctx) {
      if (token !== canonicalJson(args)) return failure("调用参数已变化", TOOL_ERRORS.stalePreview)
      const result = await run.call(tool, args, ctx)
      return "suspend" in result ? failure("参数确认工具不能再次挂起") : result
    }
  })
}

export function isApprovable(def: ToolDefinition): def is ApprovableTool {
  return typeof def.prepare === "function"
}

/** 检查一份定义能否安全执行，返回给模型看的说明。 */
export function inspectDefinition(def: ToolDefinition): Result<ToolSpec> {
  if (!toolName.test(def.name)) return failure("工具名称无效：" + def.name, 400)
  if (!def.description?.trim()) return failure("工具缺少说明：" + def.name, 400)
  if (typeof def.input?.safeParse !== "function") return failure("工具缺少参数 schema：" + def.name, 400)
  const direct = typeof def.run === "function"
  const approvable = typeof def.prepare === "function" && typeof def.commit === "function"
  if (direct === approvable) return failure("工具必须二选一：实现 run，或同时实现 prepare 和 commit：" + def.name, 400)
  if (!def.readOnly && !def.idempotent && typeof def.checkOutcome !== "function")
    return failure("有副作用的工具必须声明 idempotent 或实现 checkOutcome：" + def.name, 400)
  if (def.approvalId !== undefined && (typeof def.approvalId !== "string" || !def.approvalId.trim()))
    return failure("工具审批标识无效：" + def.name, 400)
  if (def.timeoutMs !== undefined && (!Number.isSafeInteger(def.timeoutMs) || def.timeoutMs <= 0))
    return failure("工具超时必须是正整数毫秒：" + def.name, 400)
  if (def.receipt !== undefined && typeof def.receipt !== "function")
    return failure("工具回执必须是函数：" + def.name, 400)
  try {
    const inputSchema = structuredClone(def.inputSchema ?? z.toJSONSchema(def.input, { io: "input" }))
    return success({ name: def.name, description: def.description, inputSchema })
  } catch (error) { return failure(`工具参数 schema 无法转成 JSON Schema：${def.name}：${describe(error)}`, 400) }
}
