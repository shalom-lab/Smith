import { z } from "zod"
import { maxTimerMs } from "../../interfaces/model.js"
import { describe, failure, success } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import type { ToolSpec } from "../../interfaces/model.js"
import type { ToolDefinition } from "../../interfaces/tools.js"

const toolName = /^[A-Za-z0-9_-]{1,64}$/

/** 让 TypeScript 从 inputSchema 推出 args 的类型，再以统一类型放进目录。 */
export function defineTool<A, R>(def: ToolDefinition<A, R>): ToolDefinition {
  return def as unknown as ToolDefinition
}

/** 检查一份定义能否安全执行，返回给模型看的说明。 */
export function inspectDefinition(def: ToolDefinition): Result<ToolSpec> {
  if (!def || typeof def.name !== "string" || !toolName.test(def.name)) return failure("工具名称无效：" + String(def?.name), 400)
  if (typeof def.description !== "string" || !def.description.trim()) return failure("工具缺少说明：" + def.name, 400)
  if (typeof def.inputSchema?.safeParse !== "function") return failure("工具缺少参数 schema：" + def.name, 400)
  if (def.outputSchema !== undefined && typeof def.outputSchema?.safeParse !== "function") return failure("工具结果 schema 无效：" + def.name, 400)
  if (def.title !== undefined && (typeof def.title !== "string" || !def.title.trim())) return failure("工具标题无效：" + def.name, 400)
  for (const key of ["readOnly", "planSafe", "idempotent"] as const)
    if (def[key] !== undefined && typeof def[key] !== "boolean") return failure("工具标记无效：" + key, 400)
  if (def.capabilities !== undefined && (!Array.isArray(def.capabilities) ||
      def.capabilities.some(value => value !== "network" && value !== "delete")))
    return failure("工具能力无效：" + def.name, 400)
  if (def.checkOutcome !== undefined && typeof def.checkOutcome !== "function")
    return failure("工具核实方法无效：" + def.name, 400)
  if (def.execute !== undefined
    ? typeof def.execute !== "function" || def.prepare !== undefined || def.executeApproved !== undefined
    : typeof def.prepare !== "function" || typeof def.executeApproved !== "function")
    return failure("工具需要 execute 或完整的 prepare 和 executeApproved：" + def.name, 400)
  if (!def.readOnly && !def.idempotent && typeof def.checkOutcome !== "function")
    return failure("有副作用的工具必须声明 idempotent 或实现 checkOutcome：" + def.name, 400)
  if (def.revision !== undefined && (typeof def.revision !== "string" || !def.revision.trim()))
    return failure("工具审批标识无效：" + def.name, 400)
  if (def.timeoutMs !== undefined && (!Number.isSafeInteger(def.timeoutMs) || def.timeoutMs <= 0 || def.timeoutMs > maxTimerMs))
    return failure("工具超时必须是正整数毫秒：" + def.name, 400)
  if (def.receipt !== undefined && typeof def.receipt !== "function")
    return failure("工具回执必须是函数：" + def.name, 400)
  try {
    const inputSchema = structuredClone(def.wireSchema ?? z.toJSONSchema(def.inputSchema, { io: "input" }))
    return success({ name: def.name, description: def.description, inputSchema })
  } catch (error) { return failure(`工具参数 schema 无法转成 JSON Schema：${def.name}：${describe(error)}`, 400) }
}
