import { z } from "zod"
import { compileJsonSchema } from "../core/json-schema.js"
import { failure, success } from "../core/result.js"
import type { ToolSpec } from "../interfaces/model.js"
import type { Result } from "../interfaces/result.js"
import type {
  BoundExecutionScope, GuardedTool, OperationContext, OperationOutcome, ToolDefinition, ToolRegistrationOptions,
  ToolSource, ToolPreviewContext
} from "../interfaces/tools.js"

/** 提供参数和结果类型推导。定义不安装工具，也不授予权限。 */
export function defineTool<S extends z.ZodType, O extends z.ZodType = z.ZodType>(
  definition: ToolDefinition<S, O>
): ToolDefinition<S, O> { return definition }

export type Handler<A, R> = (args: A, signal: AbortSignal, reportProgress: (text: string) => void,
  context: OperationContext) => Promise<Result<R>>
export type OutcomeCheck = (args: unknown, operationId: string, signal: AbortSignal,
  execution?: BoundExecutionScope) => Promise<Result<OperationOutcome>>

export interface Entry extends ToolSpec, ToolRegistrationOptions {
  source?: ToolSource
  parseInput: (input: unknown) => Result<unknown>
  outputSchema?: z.ZodType
  handler?: Handler<unknown, unknown>
  preHook?: (args: unknown, signal: AbortSignal) => Result<boolean> | Promise<Result<boolean>>
  guard?: GuardedTool<unknown, unknown>
  checkOutcome?: OutcomeCheck
}

/** An external schema describes the wire input. Keep all valid keys, including open object properties. */
export function catalogParser(schema: object) {
  const validator = compileJsonSchema(z.record(z.string(), z.unknown()).parse(schema))
  return (input: unknown) => {
    const checked = validator.safeParse(input)
    return checked.success ? success(input) : failure(checked.error.message, 400)
  }
}

export function localSchema(schema: z.ZodType) {
  return {
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    parseInput(input: unknown): Result<unknown> {
      const parsed = schema.safeParse(input)
      return parsed.success ? success(parsed.data) : failure(parsed.error.message, 400)
    }
  }
}

function previewContext(signal: AbortSignal, execution?: BoundExecutionScope): ToolPreviewContext {
  return { signal, sessionId: execution?.sessionId, taskId: execution?.taskId, toolScope: execution?.toolScope }
}

export function localEntry(tool: ToolDefinition, group?: string): Entry {
  const { name, description, title, readOnly, capabilities, inputSchema, outputSchema, category } = tool
  if (group !== undefined && category !== undefined && group !== category)
    throw new Error("工具与工具组的分类不一致：" + name)
  if (outputSchema !== undefined && typeof outputSchema?.safeParse !== "function") throw new Error("工具输出 Schema 无效：" + name)
  const common = { name, description, title, readOnly, capabilities, outputSchema, category: group ?? category,
    ...localSchema(inputSchema) }
  if (typeof tool.execute === "function") {
    if (tool.prepare || tool.executeApproved || tool.revision !== undefined) throw new Error("工具不能同时定义两种执行方式：" + name)
    const execute = tool.execute.bind(tool)
    return { ...common, handler: async (args, signal, reportProgress, context) =>
      execute(args, { ...context, ...previewContext(signal, context.execution), reportProgress }) }
  }
  if (typeof tool.prepare !== "function" || typeof tool.executeApproved !== "function")
    throw new Error("工具需要 execute 或完整的 prepare 和 executeApproved：" + name)
  const prepare = tool.prepare.bind(tool)
  const commit = tool.executeApproved.bind(tool)
  return { ...common, guard: {
    revision: tool.revision,
    prepare: async (args, signal, execution) => prepare(args, previewContext(signal, execution)),
    executeApproved: async (args, token, signal, reportProgress, context) =>
      commit(args, token, { ...context, ...previewContext(signal, context.execution), reportProgress })
  } }
}
