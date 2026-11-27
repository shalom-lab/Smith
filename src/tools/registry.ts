import { z } from "zod"
import type { EventSink } from "../core/events.js"
import { describe, failure, success, type Result } from "../core/result.js"
import type { ToolSpec } from "../model/adapter.js"
import { parseOutcomeResult, parsePreHookResult, parsePreviewResult, parseToolResult } from "./results.js"

export type Visibility = "resident" | "discoverable" | "internal"
export type Permission = "allow" | "ask" | "deny"
export type ToolCapability = "network" | "delete"
export interface ToolPolicy { readonly allowNetwork?: boolean; readonly allowDelete?: boolean }
/** Shorthand visibility values grant direct execution, as in the original API. */
export type Grant = Visibility | { visibility: Visibility; permission: Permission }
export const STALE_APPROVAL = 409
export interface ExecutionScope {
  readonly sessionId: string
  readonly executionId: string
}
export interface OperationContext {
  operationId: string
  readonly execution?: ExecutionScope
  invoke(name: string, args: unknown): Promise<Result<unknown>>
}
export type OperationOutcome =
  | { status: "completed"; result: Result<unknown> }
  | { status: "not_completed" }
  | { status: "unknown" }
type OutcomeCheck = (args: unknown, operationId: string, signal: AbortSignal) => Promise<Result<OperationOutcome>>
type Progress = (text: string) => void
type Handler<A, R> = (args: A, signal: AbortSignal, reportProgress: Progress, context: OperationContext) => Promise<Result<R>>
export interface ToolPreview {
  preview: string
  preconditionToken: string
}
export interface GuardedTool<A, R> {
  /** Read-only. The token identifies the target state used to generate this exact preview. */
  prepare(args: A, signal: AbortSignal): Promise<Result<ToolPreview>>
  /** Compare the token atomically at commit; on mismatch return STALE_APPROVAL without applying the write. */
  executeApproved(args: A, expectedToken: string, signal: AbortSignal,
    reportProgress: Progress, context: OperationContext): Promise<Result<R>>
}
interface Entry extends ToolSpec {
  capabilities?: readonly ToolCapability[]
  execute(args: unknown, signal: AbortSignal, reportProgress: (text: string) => void,
    stillAllowed: () => boolean, context: OperationContext): Promise<Result<unknown>>
  guard?: GuardedTool<unknown, unknown>
  checkOutcome?: OutcomeCheck
}
export class ToolRegistry {
  private readonly entries = new Map<string, Entry>()
  constructor(private readonly events?: EventSink) {}

  register<S extends z.ZodType, R>(name: string, description: string, schema: S,
    handler: Handler<z.output<S>, R>,
    preHook?: (args: z.output<S>, signal: AbortSignal) => Result<boolean> | Promise<Result<boolean>>,
    capabilities?: readonly ToolCapability[]): Result<void> {
    try {
      return this.add([{ name, description, capabilities, inputSchema: z.toJSONSchema(schema, { io: "input" }),
        async execute(input, signal, reportProgress, stillAllowed, context) {
          const args = schema.safeParse(input)
          if (!args.success) return failure(args.error.message)
          signal.throwIfAborted()
          if (preHook) {
            const checked = parsePreHookResult(await preHook(args.data, signal), name + ".preHook")
            if (!checked.ok) return checked
            if (!checked.data) return failure("工具前置校验未通过")
            signal.throwIfAborted()
          }
          if (!stillAllowed()) return failure("工具授权已变更")
          return handler(args.data, signal, reportProgress, context)
        } }])
    } catch (error) { return failure(describe(error)) }
  }

  registerGuarded<S extends z.ZodType, R>(name: string, description: string, schema: S,
    tool: GuardedTool<z.output<S>, R>, capabilities?: readonly ToolCapability[]): Result<void> {
    try {
      const guard: GuardedTool<unknown, R> = {
        async prepare(input, signal) {
          signal.throwIfAborted()
          const args = schema.safeParse(input)
          if (!args.success) return failure(args.error.message)
          return parsePreviewResult(await tool.prepare(args.data, signal), name + ".prepare")
        },
        async executeApproved(input, token, signal, reportProgress, context) {
          signal.throwIfAborted()
          const args = schema.safeParse(input)
          if (!args.success) return failure(args.error.message)
          return tool.executeApproved(args.data, token, signal, reportProgress, context)
        }
      }
      return this.add([{ name, description, capabilities, inputSchema: z.toJSONSchema(schema, { io: "input" }), guard,
        async execute(input, signal, reportProgress, stillAllowed, context) {
          const preview = await guard.prepare(input, signal)
          if (!preview.ok) return preview
          if (!stillAllowed()) return failure("工具授权已变更")
          return guard.executeApproved(input, preview.data.preconditionToken, signal, reportProgress, context)
        } }])
    } catch (error) { return failure(describe(error)) }
  }

  /** Install a host-validated external catalog as one operation. */
  registerCatalog(entries: ReadonlyArray<ToolSpec & { handler: Handler<unknown, unknown>; capabilities?: readonly ToolCapability[] }>): Result<void> {
    return this.add(entries.map(({ handler, ...spec }) => ({
      ...spec, execute(args, signal, progress, stillAllowed, context) {
        signal.throwIfAborted()
        return stillAllowed() ? handler(args, signal, progress, context) : Promise.resolve(failure("工具授权已变更"))
      }
    })))
  }

  registerOutcomeCheck(name: string, check: OutcomeCheck): Result<void> {
    const entry = this.entries.get(name)
    if (!entry) return failure("工具尚未注册")
    entry.checkOutcome = check
    return success(undefined)
  }

  unregister(name: string): Result<void> {
    if (!this.entries.delete(name)) return failure("工具尚未注册")
    this.events?.emit({ type: "tool_unregistered", detail: name })
    return success(undefined)
  }

  private add(entries: Entry[]): Result<void> {
    const names = new Set(["ask_user", "search_tools", "expand_tool", "spawn_agent", ...this.entries.keys()])
    for (const entry of entries) {
      if (names.has(entry.name)) return failure("工具名称重复或已保留：" + entry.name)
      names.add(entry.name)
    }
    for (const entry of entries) this.entries.set(entry.name, entry)
    for (const entry of entries) this.events?.emit({ type: "tool_registered", detail: entry.name })
    return success(undefined)
  }

  scope(grants: Pick<ReadonlyMap<string, Grant>, "get">, policy: ToolPolicy = {}) {
    const registry = this.entries
    const permission = (name: string): Permission => {
      const grant = grants.get(name)
      const tool = registry.get(name)
      if (!grant || !tool || (policy.allowNetwork === false && tool.capabilities?.includes("network")) ||
        (policy.allowDelete === false && tool.capabilities?.includes("delete"))) return "deny"
      return typeof grant === "string" ? "allow" : grant.permission
    }
    const visibility = (name: string) => {
      const grant = grants.get(name)
      return typeof grant === "string" ? grant : grant?.visibility
    }
    const isVisible = (name: string, expanded: readonly string[]) => permission(name) !== "deny" &&
      (visibility(name) === "resident" || (visibility(name) === "discoverable" && expanded.includes(name)))
    const spec = ({ name, description, inputSchema }: Entry): ToolSpec => ({ name, description, inputSchema })
    async function dispatch(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
      progress: Progress, operationId: string, path: readonly string[], parentAllowed: () => boolean,
      approvedToken?: string, execution?: ExecutionScope): Promise<Result<unknown>> {
      const entry = registry.get(name)
      const allowed = () => parentAllowed() && registry.get(name) === entry && permission(name) !== "deny" &&
        (isVisible(name, expanded) || (path.length > 0 && visibility(name) === "internal"))
      if (!entry || !allowed()) return failure("工具未开放")
      if (path.includes(name)) return failure("嵌套工具调用形成循环")
      if (approvedToken === undefined && permission(name) !== "allow") {
        return failure("请由模型在顶层调用 " + name + " 以获取本次授权")
      }
      const stillAllowed = () => allowed() && (approvedToken !== undefined || permission(name) === "allow")
      let active = true
      let sequence = 0
      const context: OperationContext = { operationId, execution, invoke(child, input) {
        return dispatch(child, input, expanded, signal, progress, operationId + "/" + (++sequence),
          [...path, name], () => active && stillAllowed(), undefined, execution)
      } }
      try {
        signal.throwIfAborted()
        if (approvedToken !== undefined) {
          if (!entry.guard) return failure("此工具缺少条件执行能力")
          return parseToolResult(await entry.guard.executeApproved(args, approvedToken, signal, progress, context),
            name + ".executeApproved")
        }
        return parseToolResult(await entry.execute(args, signal, progress, stillAllowed, context), name)
      } catch (error) { return failure(describe(error)) }
      finally { active = false }
    }
    return {
      permission,
      visible: (expanded: readonly string[]) => [...registry.values()].filter(tool => isVisible(tool.name, expanded)).map(spec),
      search: (query: string) => [...registry.values()].filter(tool => permission(tool.name) !== "deny" && visibility(tool.name) !== "internal" &&
        (tool.name + " " + tool.description).toLowerCase().includes(query.toLowerCase()))
        .slice(0, 8).map(({ name, description }) => ({ name, description })),
      has: (name: string) => permission(name) !== "deny" && visibility(name) !== "internal",
      async checkOutcome(name: string, args: unknown, operationId: string, signal: AbortSignal): Promise<Result<OperationOutcome>> {
        const entry = registry.get(name)
        if (!entry || permission(name) === "deny") return failure("工具核实权限已撤销")
        try {
          signal.throwIfAborted()
          if (!entry.checkOutcome) return success({ status: "unknown" })
          const checked = await entry.checkOutcome(args, operationId, signal)
          signal.throwIfAborted()
          if (registry.get(name) !== entry || permission(name) === "deny") return failure("工具核实权限已撤销")
          return parseOutcomeResult(checked, name + ".checkOutcome")
        } catch (error) { return failure(describe(error)) }
      },
      async prepare(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal): Promise<Result<ToolPreview>> {
        if (!isVisible(name, expanded)) return failure("工具未开放")
        const guard = registry.get(name)?.guard
        if (!guard) return failure("此工具缺少版本化授权预览，请使用 registerGuarded 注册")
        try { return await guard.prepare(args, signal) } catch (error) { return failure(describe(error)) }
      },
      async executeApproved(name: string, args: unknown, expectedToken: string, expanded: readonly string[],
        signal: AbortSignal, reportProgress: Progress = () => {}, operationId: string = crypto.randomUUID(),
        execution?: ExecutionScope): Promise<Result<unknown>> {
        return dispatch(name, args, expanded, signal, reportProgress, operationId, [], () => true, expectedToken, execution)
      },
      async execute(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
        reportProgress: Progress = () => {}, operationId: string = crypto.randomUUID(), execution?: ExecutionScope) {
        return dispatch(name, args, expanded, signal, reportProgress, operationId, [], () => true, undefined, execution)
      }
    }
  }
}
export type ScopedTools = ReturnType<ToolRegistry["scope"]>
