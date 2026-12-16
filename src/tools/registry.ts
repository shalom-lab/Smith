import { z } from "zod"
import { toJsonValue } from "../storage/storage.js"
import { emitSafely } from "../core/events.js"
import { describe, failure, success } from "../core/result.js"
import { builtinSpecs } from "./builtins.js"
import { parseOutcomeResult, parsePreHookResult, parsePreviewResult, parseToolResult } from "./results.js"
import type { EventSink } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { ToolSpec } from "../interfaces/model.js"
import {
  type ToolCategory, toolScopeSchema, toolCategorySchema, type Permission, type ToolCapability,
  type ToolSource, type ToolInfo, type ToolSearchPage, type ToolPolicy, type ToolGrants,
  type ExecutionScope, type BoundExecutionScope, type OperationContext, type OperationOutcome, type ToolPreview,
  type ApprovalBinding, type GuardedTool, type ToolRegistrationOptions, type ScopedTools
} from "../interfaces/tools.js"
import { builtinToolCategory, smithToolCategories } from "./categories.js"

export {
  toolScopeSchema, type ToolScope, type Visibility, type Permission, type ToolCapability,
  type ToolSource, type ToolInfo, type ToolSearchPage, type ToolPolicy, type Grant, type ToolGrants,
  type ExecutionScope, type BoundExecutionScope, type OperationContext, type OperationOutcome, type ToolPreview,
  type ApprovalBinding, type GuardedTool, type ToolRegistrationOptions, type ScopedTools
} from "../interfaces/tools.js"

// Only kernel registrations may use these names as a planning exemption.
// The plan tool writes task-local progress, never workspace content.
const planningBuiltins = new Set(["list_mounts", "list_files", "read_file", "search_history", "read_message",
  "search_memory", "list_prompt_presets", "read_prompt_preset", "read_diagnostics", "report_status", "plan"])

export const STALE_APPROVAL = 409
function snapshotExecution(execution?: ExecutionScope): Result<BoundExecutionScope | undefined> {
  if (!execution) return success(undefined)
  const { sessionId, taskId = execution.executionId, executionId, toolScope } = execution
  if (typeof taskId !== "string" || !taskId.trim() || (executionId !== undefined && executionId !== taskId))
    return failure("工具任务标识缺失或不一致", 400)
  return success(Object.freeze({ sessionId, taskId, executionId: taskId,
    ...(toolScope && { toolScope: Object.freeze({ ...toolScope }) }) }))
}
type OutcomeCheck = (args: unknown, operationId: string, signal: AbortSignal,
  execution?: BoundExecutionScope) => Promise<Result<OperationOutcome>>
type Progress = (text: string) => void
type Handler<A, R> = (args: A, signal: AbortSignal, reportProgress: Progress, context: OperationContext) => Promise<Result<R>>

export function boundGuardRevision(release: string, binding?: ApprovalBinding): string | undefined {
  if (!binding) return undefined
  if (typeof binding.approvalScope !== "string" || !binding.approvalScope.trim())
    throw new Error("持久审批需要稳定的目标标识")
  return JSON.stringify([release, binding.approvalScope])
}

interface Entry extends ToolSpec, ToolRegistrationOptions {
  source?: ToolSource
  execute(args: unknown, signal: AbortSignal, reportProgress: (text: string) => void,
    stillAllowed: () => boolean, context: OperationContext): Promise<Result<unknown>>
  guard?: GuardedTool<unknown, unknown>
  checkOutcome?: OutcomeCheck
}
type InstalledTool = Entry & { category: ToolCategory; registrationId: string; revision?: string; connection?: AbortSignal }
type CatalogEntry = ToolSpec & ToolRegistrationOptions & Pick<Entry, "guard"> & {
  source?: Exclude<ToolSource, { kind: "builtin" }>
  handler: Handler<unknown, unknown>
}

function guardedExecution(name: string, guard: GuardedTool<unknown, unknown>): Entry["execute"] {
  return async (args, signal, progress, stillAllowed, context) => {
    const preview = parsePreviewResult(await guard.prepare(args, signal, context.execution), name + ".prepare")
    if (!preview.ok) return preview
    signal.throwIfAborted()
    if (!stillAllowed()) return failure("工具授权已变更")
    return guard.executeApproved(args, preview.data.preconditionToken, signal, progress, context)
  }
}

type RegistrationOptions = readonly ToolCapability[] | ToolRegistrationOptions
function registrationOptions(options: RegistrationOptions = {}): ToolRegistrationOptions {
  if (Array.isArray(options)) return { capabilities: options }
  const { capabilities, category, readOnly } = options as ToolRegistrationOptions
  return { capabilities, category, readOnly }
}
type InstallGroup = (group: Pick<ToolRegistry, "register" | "registerGuarded" | "registerOutcomeCheck">) => Result<void>

function catalogInfo(tool: InstalledTool): ToolInfo {
  return { name: tool.name, description: tool.description, category: tool.category, source: { ...(tool.source ?? { kind: "local" }) },
    supportsApproval: true }
}
function runtimeInfo({ name, description }: ToolSpec): ToolInfo {
  return { name, description, source: { kind: "builtin" }, category: builtinToolCategory(name), supportsApproval: false }
}

const boundToken = z.object({
  format: z.literal("smith-approval/1"), tool: z.string(), revision: z.string().nullable(),
  registry: z.string(), registration: z.string(), target: z.string(),
  execution: z.object({ sessionId: z.string(), executionId: z.string(), toolScope: toolScopeSchema.optional() }).optional()
})
const catalogSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("mcp"), namespace: z.string().min(1), remoteName: z.string().min(1) })
]).optional()
function toolIdentity(tool: Entry) {
  const source = tool.source
  return JSON.stringify(source?.kind === "mcp"
    ? ["mcp", source.namespace, source.remoteName, tool.name] : [source?.kind ?? "local", tool.name])
}

// Plain tools approve the JSON invocation. Only a guard can attest to resource state.
function invocationPreview(name: string, args: unknown): Result<ToolPreview> {
  const input = toJsonValue(args)
  if (!input.ok) return input
  const preview = "确认调用 " + name + "，参数如下（仅确认参数，不校验目标版本）\n" + JSON.stringify(input.data, null, 2)
  return success({ preview, preconditionToken: JSON.stringify(input.data) })
}

// Target tokens belong to the resource. Registration identity belongs to the host.
function approvalToken(tool: InstalledTool, registryId: string, targetToken: string, execution?: BoundExecutionScope) {
  return JSON.stringify({ format: "smith-approval/1", tool: toolIdentity(tool), revision: tool.revision ?? null,
    registry: registryId, registration: tool.registrationId, target: targetToken,
    // Keep the version 1 wire format for outstanding approvals.
    execution: execution && { sessionId: execution.sessionId, executionId: execution.taskId, toolScope: execution.toolScope } })
}
function targetToken(tool: InstalledTool, registryId: string, token: string, execution?: BoundExecutionScope): string | undefined {
  try {
    const parsed = boundToken.safeParse(JSON.parse(token))
    if (!parsed.success) return undefined
    const saved = parsed.data
    if (saved.execution?.sessionId !== execution?.sessionId || saved.execution?.executionId !== execution?.taskId)
      return undefined
    if (saved.execution?.toolScope?.defaultMountId !== execution?.toolScope?.defaultMountId ||
        saved.execution?.toolScope?.id !== execution?.toolScope?.id ||
        saved.execution?.toolScope?.version !== execution?.toolScope?.version ||
        saved.execution?.toolScope?.membershipVersion !== execution?.toolScope?.membershipVersion ||
        JSON.stringify(saved.execution?.toolScope?.sessionMounts) !== JSON.stringify(execution?.toolScope?.sessionMounts)) return undefined
    if (saved.tool !== toolIdentity(tool) || saved.revision !== (tool.revision ?? null)) return undefined
    // A different registry must explicitly attest to a stable release to resume a saved approval.
    if (saved.registry === registryId ? saved.registration !== tool.registrationId : !tool.revision) return undefined
    return saved.target
  } catch { return undefined }
}
export class ToolRegistry {
  private readonly entries = new Map<string, InstalledTool>()
  private readonly id = crypto.randomUUID()
  private readonly connections = new WeakSet<AbortSignal>()
  constructor(private readonly events?: EventSink) {}

  private announce(type: "tool_registered" | "tool_unregistered", name: string) {
    emitSafely(this.events, { type, detail: name })
  }

  /** Host inventory, including conditional runtime builtins. Model visibility is decided by the scope. */
  list(category?: ToolCategory): ToolInfo[] {
    const tools = [...builtinSpecs.map(runtimeInfo), ...[...this.entries.values()].map(catalogInfo)]
    return category === undefined ? tools : tools.filter(tool => tool.category === category)
  }

  describe(name: string): ToolInfo | undefined {
    const builtin = builtinSpecs.find(tool => tool.name === name)
    if (builtin) return runtimeInfo(builtin)
    const entry = this.entries.get(name)
    return entry && catalogInfo(entry)
  }

  /** Opaque identity of this installation; unregistering and reinstalling creates a new identity. */
  registrationId(name: string): string | undefined { return this.entries.get(name)?.registrationId }

  register<S extends z.ZodType, R>(name: string, description: string, schema: S,
    handler: Handler<z.output<S>, R>,
    preHook?: (args: z.output<S>, signal: AbortSignal) => Result<boolean> | Promise<Result<boolean>>,
    options?: RegistrationOptions): Result<void> {
    try {
      return this.add([{ name, description, ...registrationOptions(options), inputSchema: z.toJSONSchema(schema, { io: "input" }),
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
    tool: GuardedTool<z.output<S>, R>, options?: RegistrationOptions): Result<void> {
    try {
      const prepare = tool.prepare.bind(tool)
      const commit = tool.executeApproved.bind(tool)
      const guard: GuardedTool<unknown, R> = {
        revision: tool.revision,
        async prepare(input, signal, execution) {
          signal.throwIfAborted()
          const args = schema.safeParse(input)
          if (!args.success) return failure(args.error.message)
          return prepare(args.data, signal, execution)
        },
        async executeApproved(input, token, signal, reportProgress, context) {
          signal.throwIfAborted()
          const args = schema.safeParse(input)
          if (!args.success) return failure(args.error.message)
          return commit(args.data, token, signal, reportProgress, context)
        }
      }
      return this.add([{ name, description, ...registrationOptions(options), inputSchema: z.toJSONSchema(schema, { io: "input" }),
        guard, execute: guardedExecution(name, guard) }])
    } catch (error) { return failure(describe(error)) }
  }

  /** Publish one set of Smith module tools together, preserving their input validators and guards. */
  registerBuiltinGroup(install: InstallGroup): Result<void>
  registerBuiltinGroup(category: ToolCategory, install: InstallGroup): Result<void>
  registerBuiltinGroup(categoryOrInstall: ToolCategory | InstallGroup, install?: InstallGroup): Result<void> {
    try {
      const category = typeof categoryOrInstall === "function" ? undefined : toolCategorySchema.parse(categoryOrInstall)
      const populate = typeof categoryOrInstall === "function" ? categoryOrInstall : install
      if (!populate) return failure("工具组缺少注册函数")
      const group = new ToolRegistry()
      const result = populate(group)
      if (!result.ok) return result
      return this.add([...group.entries.values()].map(entry => ({ ...entry, category: category ?? entry.category, source: { kind: "builtin" } })))
    } catch (error) { return failure(describe(error)) }
  }

  /** Install a host-validated external catalog as one operation. */
  registerCatalog(entries: ReadonlyArray<CatalogEntry>, connection?: AbortSignal): Result<void> {
    try {
      const tools = entries.map(({ handler, guard, ...spec }) => {
        if (!catalogSource.safeParse(spec.source).success) throw new Error("外部工具目录来源无效：" + spec.name)
        const installedGuard = guard && { revision: guard.revision,
          prepare: guard.prepare.bind(guard), executeApproved: guard.executeApproved.bind(guard) }
        const direct: Entry["execute"] = (args, signal, progress, stillAllowed, context) => {
          signal.throwIfAborted()
          return stillAllowed() ? handler(args, signal, progress, context) : Promise.resolve(failure("工具授权已变更"))
        }
        return { ...spec, guard: installedGuard, execute: installedGuard ? guardedExecution(spec.name, installedGuard) : direct }
      })
      return this.add(tools, connection)
    } catch (error) { return failure(describe(error)) }
  }

  registerOutcomeCheck(name: string, check: OutcomeCheck): Result<void> {
    const entry = this.entries.get(name)
    if (!entry) return failure("工具尚未注册")
    entry.checkOutcome = check
    return success(undefined)
  }

  unregister(name: string): Result<void> {
    if (!this.entries.delete(name)) return failure("工具尚未注册")
    this.announce("tool_unregistered", name)
    return success(undefined)
  }

  private add(entries: Entry[], connection?: AbortSignal): Result<void> {
    if (connection?.aborted) return failure("工具目录连接已关闭")
    const names = new Set<string>([...builtinSpecs.map(tool => tool.name), ...this.entries.keys()])
    const installed: InstalledTool[] = []
    for (const entry of entries) {
      if (names.has(entry.name)) return failure("工具名称重复或已保留：" + entry.name)
      const category = entry.category === undefined ? smithToolCategories.other : entry.category
      if (!toolCategorySchema.safeParse(category).success) return failure("工具分类无效：" + entry.name, 400)
      const revision = entry.guard?.revision
      if (revision !== undefined && (typeof revision !== "string" || !revision.trim())) return failure("工具修订标识无效：" + entry.name)
      names.add(entry.name)
      installed.push({ ...entry, category, inputSchema: structuredClone(entry.inputSchema),
        source: entry.source && { ...entry.source }, capabilities: entry.capabilities?.slice(),
        registrationId: crypto.randomUUID(), revision, connection })
    }
    if (connection && !this.connections.has(connection)) {
      this.connections.add(connection)
      connection.addEventListener("abort", () => {
        const expired = [...this.entries.values()].filter(tool => tool.connection === connection)
        for (const tool of expired) this.entries.delete(tool.name)
        for (const tool of expired) this.announce("tool_unregistered", tool.name)
      }, { once: true })
    }
    for (const entry of installed) this.entries.set(entry.name, entry)
    for (const entry of installed) {
      if (this.entries.get(entry.name) === entry) this.announce("tool_registered", entry.name)
    }
    return success(undefined)
  }

  scope(grants: ToolGrants, policy: ToolPolicy = {}) {
    const registry = this.entries
    const registryId = this.id
    const permission = (name: string): Permission => {
      const tool = registry.get(name)
      const grant = grants.get(name, tool?.registrationId)
      if (policy.planOnly && tool && (tool.capabilities?.includes("delete") ||
        !(tool.readOnly === true || tool.source?.kind === "builtin" && planningBuiltins.has(name)))) return "deny"
      if (!grant || !tool || (policy.allowNetwork === false && tool.capabilities?.includes("network")) ||
        (policy.allowDelete === false && tool.capabilities?.includes("delete"))) return "deny"
      return typeof grant === "string" ? "allow" : grant.permission
    }
    const visibility = (name: string) => {
      const grant = grants.get(name, registry.get(name)?.registrationId)
      return typeof grant === "string" ? grant : grant?.visibility
    }
    const isVisible = (name: string, expanded: readonly string[]) => permission(name) !== "deny" &&
      (visibility(name) === "resident" || (visibility(name) === "discoverable" && expanded.includes(name)))
    const spec = ({ name, description, inputSchema }: Entry): ToolSpec =>
      ({ name, description, inputSchema: structuredClone(inputSchema) })
    async function dispatch(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
      progress: Progress, operationId: string, path: readonly string[], parentAllowed: () => boolean,
      approvedToken?: string, execution?: BoundExecutionScope): Promise<Result<unknown>> {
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
      const context: OperationContext = { operationId, execution, allowNetwork: policy.allowNetwork, invoke(child, input) {
        return dispatch(child, input, expanded, signal, progress, operationId + "/" + (++sequence),
          [...path, name], () => active && stillAllowed(), undefined, execution)
      } }
      try {
        signal.throwIfAborted()
        if (approvedToken !== undefined) {
          const target = targetToken(entry, registryId, approvedToken, execution)
          if (target === undefined) return failure("工具注册已变更，需要重新预览", STALE_APPROVAL)
          if (entry.guard) {
            return parseToolResult(await entry.guard.executeApproved(args, target, signal, progress, context),
              name + ".executeApproved")
          }
          const input = toJsonValue(args)
          if (!input.ok) return input
          if (JSON.stringify(input.data) !== target) return failure("调用参数已改变，请重新确认", STALE_APPROVAL)
          args = input.data
        }
        return parseToolResult(await entry.execute(args, signal, progress, stillAllowed, context), name)
      } catch (error) { return failure(describe(error)) }
      finally { active = false }
    }
    const canDiscover = (name: string) => permission(name) !== "deny" && visibility(name) !== "internal"
    const discoverable = (tool: InstalledTool, query: string, category?: ToolCategory) => canDiscover(tool.name) &&
      (category === undefined || category === tool.category) &&
      (!query || (tool.name + " " + tool.description).toLowerCase().includes(query.toLowerCase()))
    return {
      forPlan: (): ScopedTools => this.scope(grants, { ...policy, planOnly: true }),
      permission,
      list: (category?: ToolCategory) => [...registry.values()].filter(tool => discoverable(tool, "", category)).map(catalogInfo),
      visible: (expanded: readonly string[]) => [...registry.values()].filter(tool => isVisible(tool.name, expanded)).map(spec),
      search: (query: string) => [...registry.values()].filter(tool => discoverable(tool, query))
        .slice(0, 8).map(({ name, description }) => ({ name, description })),
      searchPage(query: string, { cursor, limit = 8, category }: { cursor?: string; limit?: number; category?: ToolCategory } = {}): Result<ToolSearchPage> {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) return failure("工具页大小必须在 1 至 32 之间")
        if (category !== undefined && !toolCategorySchema.safeParse(category).success) return failure("工具分类无效", 400)
        const items: ToolInfo[] = []
        for (const name of [...registry.keys()].sort()) {
          const tool = registry.get(name)!
          if ((cursor !== undefined && name <= cursor) || !discoverable(tool, query, category)) continue
          if (items.length === limit) return success({ items, hasMore: true, nextCursor: items[limit - 1].name })
          items.push(catalogInfo(tool))
        }
        return success({ items, hasMore: false })
      },
      has: canDiscover,
      async checkOutcome(name: string, args: unknown, operationId: string, signal: AbortSignal,
        execution?: ExecutionScope): Promise<Result<OperationOutcome>> {
        const entry = registry.get(name)
        if (!entry || permission(name) === "deny") return failure("工具核实权限已撤销")
        try {
          signal.throwIfAborted()
          if (!entry.checkOutcome) return success({ status: "unknown" })
          const scope = snapshotExecution(execution)
          if (!scope.ok) return scope
          const checked = await entry.checkOutcome(args, operationId, signal, scope.data)
          signal.throwIfAborted()
          if (registry.get(name) !== entry || permission(name) === "deny") return failure("工具核实权限已撤销")
          return parseOutcomeResult(checked, name + ".checkOutcome")
        } catch (error) { return failure(describe(error)) }
      },
      async prepare(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
        previousToken?: string, execution?: ExecutionScope): Promise<Result<ToolPreview>> {
        if (!isVisible(name, expanded)) return failure("工具未开放")
        const tool = registry.get(name)
        if (!tool) return failure("工具未开放")
        const snapshot = snapshotExecution(execution)
        if (!snapshot.ok) return snapshot
        const scope = snapshot.data
        try {
          signal.throwIfAborted()
          const result = tool.guard
            ? parsePreviewResult(await tool.guard.prepare(args, signal, scope), name + ".prepare")
            : invocationPreview(name, args)
          if (!result.ok) return result
          signal.throwIfAborted()
          if (registry.get(name) !== tool || !isVisible(name, expanded)) return failure("预览期间工具授权已变更")
          const { preview, preconditionToken } = result.data
          const bound = previousToken !== undefined && targetToken(tool, registryId, previousToken, scope) === preconditionToken
            ? previousToken : approvalToken(tool, registryId, preconditionToken, scope)
          return success({ ...(!tool.guard && { kind: "invocation" as const }), preview, preconditionToken: bound })
        } catch (error) { return failure(describe(error)) }
      },
      async executeApproved(name: string, args: unknown, expectedToken: string, expanded: readonly string[],
        signal: AbortSignal, reportProgress: Progress = () => {}, operationId: string = crypto.randomUUID(),
        execution?: ExecutionScope): Promise<Result<unknown>> {
        const scope = snapshotExecution(execution)
        if (!scope.ok) return scope
        return dispatch(name, args, expanded, signal, reportProgress, operationId, [], () => true, expectedToken, scope.data)
      },
      async execute(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
        reportProgress: Progress = () => {}, operationId: string = crypto.randomUUID(), execution?: ExecutionScope) {
        const scope = snapshotExecution(execution)
        if (!scope.ok) return scope
        return dispatch(name, args, expanded, signal, reportProgress, operationId, [], () => true, undefined, scope.data)
      }
    } satisfies ScopedTools
  }
}
