import { z } from "zod"
import { toJsonValue } from "../storage/storage.js"
import { catalogParser, localEntry, localSchema, type Handler, type Entry, type OutcomeCheck } from "./definition.js"
import { approvalToken, targetToken, inputKeyFor, invocationPreview } from "./approval.js"
import type { ToolDefinition, ToolInvocation } from "../interfaces/tools.js"
import { emitSafely } from "../core/events.js"
import { describe, failure, success } from "../core/result.js"
import { builtinSpecs } from "./builtins.js"
import { parseOutcomeResult, parsePreHookResult, parsePreviewResult, parseToolResult } from "./results.js"
import type { EventSink } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { ToolSpec } from "../interfaces/model.js"
import {
  type ToolCategory, toolCategorySchema, type Permission, type ToolCapability,
  type ToolSource, type ToolInfo, type ToolSearchPage, type ToolPolicy, type ToolGrants,
  type ExecutionScope, type BoundExecutionScope, type OperationContext, type OperationOutcome, type ToolPreview,
  type ApprovalBinding, type GuardedTool, type ToolRegistrationOptions, type ScopedTools
} from "../interfaces/tools.js"
import { builtinToolCategory, smithToolCategories } from "./categories.js"

export {
  toolScopeSchema, type ToolScope, type Visibility, type Permission, type ToolCapability,
  type ToolSource, type ToolInfo, type ToolSearchPage, type ToolPolicy, type Grant, type ToolGrants,
  type ExecutionScope, type BoundExecutionScope, type OperationContext, type OperationOutcome, type ToolPreview,
  type ToolDefinition, type ToolContext, type ToolPreviewContext, type ToolInvocation,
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
type Progress = (text: string) => void

export function boundGuardRevision(release: string, binding?: ApprovalBinding): string | undefined {
  if (!binding) return undefined
  if (typeof binding.approvalScope !== "string" || !binding.approvalScope.trim())
    throw new Error("持久审批需要稳定的目标标识")
  return JSON.stringify([release, binding.approvalScope])
}

export type InstalledTool = Entry & { category: ToolCategory; registrationId: string; revision?: string; connection?: AbortSignal }
type CatalogEntry = ToolSpec & ToolRegistrationOptions & Partial<Pick<Entry, "guard" | "parseInput">> & {
  source?: Exclude<ToolSource, { kind: "builtin" }>
  handler: Handler<unknown, unknown>
}

type RegistrationOptions = readonly ToolCapability[] | ToolRegistrationOptions
function registrationOptions(options: RegistrationOptions = {}): ToolRegistrationOptions {
  if (Array.isArray(options)) return { capabilities: options }
  const { title, capabilities, category, readOnly } = options as ToolRegistrationOptions
  return { title, capabilities, category, readOnly }
}
type InstallGroup = (group: Pick<ToolRegistry, "register" | "registerGuarded" | "registerOutcomeCheck">) => Result<void>

function catalogInfo(tool: InstalledTool): ToolInfo {
  return { name: tool.name, description: tool.description, category: tool.category, source: { ...(tool.source ?? { kind: "local" }) },
    ...(tool.title && { title: tool.title }), readOnly: tool.readOnly === true ||
      (tool.source?.kind === "builtin" && planningBuiltins.has(tool.name) && tool.name !== "plan"),
    capabilities: tool.capabilities?.slice() ?? [], approvalKind: tool.guard ? "conditional" : "invocation", supportsApproval: true }
}
function runtimeInfo({ name, description }: ToolSpec): ToolInfo {
  return { name, description, source: { kind: "builtin" }, category: builtinToolCategory(name), supportsApproval: false, approvalKind: "none" }
}

const catalogSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("mcp"), namespace: z.string().min(1), remoteName: z.string().min(1) })
]).optional()
function validateOutput(tool: InstalledTool, raw: unknown, source: string): Result<unknown> {
  const result = parseToolResult(raw, source)
  if (!result.ok || !tool.outputSchema) return result
  try {
    const checked = tool.outputSchema.safeParse(result.data)
    if (checked.success) return parseToolResult({ ...result, data: checked.data }, source)
  } catch { /* Do not send private output or validator details to the model. */ }
  return failure(tool.name + " 返回的数据不符合输出 Schema", 422)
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

  register<S extends z.ZodType, O extends z.ZodType>(definition: ToolDefinition<S, O>): Result<void>
  register<S extends z.ZodType, R>(name: string, description: string, schema: S,
    handler: Handler<z.output<S>, R>, preHook?: (args: z.output<S>, signal: AbortSignal) =>
      Result<boolean> | Promise<Result<boolean>>, options?: RegistrationOptions): Result<void>
  register(name: string | ToolDefinition, description?: string, schema?: z.ZodType, handler?: Handler<unknown, unknown>,
    preHook?: Entry["preHook"], options?: RegistrationOptions): Result<void> {
    try {
      if (typeof name !== "string") return this.add([localEntry(name)])
      if (!schema || !handler || description === undefined) return failure("工具定义不完整", 400)
      return this.add([{ name, description, ...registrationOptions(options), ...localSchema(schema), handler, preHook }])
    } catch (error) { return failure(describe(error)) }
  }

  registerGuarded<S extends z.ZodType, R>(name: string, description: string, schema: S,
    tool: GuardedTool<z.output<S>, R>, options?: RegistrationOptions): Result<void> {
    try {
      const guard = { revision: tool.revision, prepare: tool.prepare.bind(tool), executeApproved: tool.executeApproved.bind(tool) }
      return this.add([{ name, description, ...registrationOptions(options), ...localSchema(schema), guard }])
    } catch (error) { return failure(describe(error)) }
  }

  /** 一次安装整组本地工具。dispose 只移除这一次安装的条目。 */
  registerGroup({ category, tools }: { category: ToolCategory; tools: readonly ToolDefinition[] }): Result<{ dispose(): void }> {
    try {
      if (!toolCategorySchema.safeParse(category).success || !Array.isArray(tools) || !tools.length)
        return failure("请提供有效的分类和非空工具组", 400)
      const owner = new AbortController()
      const installed = this.add(tools.map(tool => localEntry(tool, category)), owner.signal)
      return installed.ok ? success({ dispose: () => owner.abort() }) : installed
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

  /** Validate and install an external catalog atomically. Custom schema dialects can supply parseInput. */
  registerCatalog(entries: ReadonlyArray<CatalogEntry>, connection?: AbortSignal): Result<void> {
    try {
      const tools = entries.map(({ handler, guard, ...spec }) => {
        if (!catalogSource.safeParse(spec.source).success) throw new Error("外部工具目录来源无效：" + spec.name)
        const installedGuard = guard && { revision: guard.revision,
          prepare: guard.prepare.bind(guard), executeApproved: guard.executeApproved.bind(guard) }
        const parseInput = spec.parseInput ?? catalogParser(spec.inputSchema)
        return { ...spec, parseInput, guard: installedGuard, handler }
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
      if (typeof entry.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(entry.name))
        return failure("工具名只能包含 1 至 64 个英文字母、数字、下划线或连字符", 400)
      if (typeof entry.description !== "string" || (entry.title !== undefined && (typeof entry.title !== "string" || !entry.title.trim())))
        return failure("工具标题或描述无效：" + entry.name, 400)
      if (typeof entry.parseInput !== "function" || (entry.readOnly !== undefined && typeof entry.readOnly !== "boolean") ||
          (entry.capabilities !== undefined && (!Array.isArray(entry.capabilities) ||
            entry.capabilities.some(item => item !== "network" && item !== "delete"))))
        return failure("工具参数校验器或能力无效：" + entry.name, 400)
      if (!entry.guard && typeof entry.handler !== "function") return failure("工具缺少执行函数：" + entry.name, 400)
      if (names.has(entry.name)) return failure("工具名称重复或已保留：" + entry.name)
      const category = entry.category === undefined ? smithToolCategories.other : entry.category
      if (!toolCategorySchema.safeParse(category).success) return failure("工具分类无效：" + entry.name, 400)
      const revision = entry.guard?.revision
      if (revision !== undefined && (typeof revision !== "string" || !revision.trim())) return failure("工具修订标识无效：" + entry.name)
      names.add(entry.name)
      installed.push({ ...entry, title: entry.title?.trim(), category, inputSchema: structuredClone(entry.inputSchema),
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
      approvedToken?: string, execution?: BoundExecutionScope, invocation?: ToolInvocation): Promise<Result<unknown>> {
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
          [...path, name], () => active && stillAllowed(), undefined, execution, invocation)
      } }
      try {
        signal.throwIfAborted()
        const parsed = entry.parseInput(args)
        if (!parsed.ok) return parsed
        signal.throwIfAborted()
        if (!stillAllowed()) return failure("工具授权已变更")
        args = parsed.data
        let target: string | undefined
        if (approvedToken !== undefined || invocation?.denied?.length) {
          const input = toJsonValue(args)
          if (!input.ok) return input
          args = input.data
          const key = await inputKeyFor(name, input.data)
          if (invocation?.denied?.includes(key)) return failure("用户已拒绝相同操作")
          if (approvedToken !== undefined) {
            target = targetToken(entry, registryId, key, approvedToken, execution)
            if (target === undefined) return failure("工具或参数已变更，需要重新预览", STALE_APPROVAL)
          }
          signal.throwIfAborted()
          if (!stillAllowed()) return failure("工具授权已变更")
        }
        if (entry.guard && target === undefined) {
          // Parse once on a direct grant. A preview must not mutate the input passed to the writer.
          const preview = parsePreviewResult(await entry.guard.prepare(structuredClone(args), signal, execution), name + ".prepare")
          if (!preview.ok) return preview
          target = preview.data.preconditionToken
        }
        if (entry.preHook) {
          const checked = parsePreHookResult(await entry.preHook(structuredClone(args), signal), name + ".preHook")
          if (!checked.ok) return checked
          if (!checked.data) return failure("工具前置校验未通过")
        }
        signal.throwIfAborted()
        if (!stillAllowed()) return failure("工具授权已变更")
        if (!path.length && invocation?.onStart) {
          invocation.onStart()
          signal.throwIfAborted()
          if (!stillAllowed()) return failure("工具授权已变更")
        }
        return entry.guard
          ? validateOutput(entry, await entry.guard.executeApproved(args, target!, signal, progress, context), name + ".executeApproved")
          : validateOutput(entry, await entry.handler!(args, signal, progress, context), name)
      } catch (error) { return failure(describe(error)) }
      finally { active = false }
    }
    const canDiscover = (name: string) => permission(name) !== "deny" && visibility(name) !== "internal"
    const discoverable = (tool: InstalledTool, query: string, category?: ToolCategory) => canDiscover(tool.name) &&
      (category === undefined || category === tool.category) &&
      (!query || (tool.name + " " + tool.description + (tool.title ? " " + tool.title : "")).toLowerCase().includes(query.toLowerCase()))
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
          const outcome = parseOutcomeResult(checked, name + ".checkOutcome")
          if (!outcome.ok || outcome.data.status !== "completed" || !entry.outputSchema) return outcome
          return success({ status: "completed", result: validateOutput(entry, outcome.data.result, name + ".checkOutcome") })
        } catch (error) { return failure(describe(error)) }
      },
      async prepare(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
        previousToken?: string, execution?: ToolInvocation): Promise<Result<ToolPreview>> {
        if (!isVisible(name, expanded)) return failure("工具未开放")
        const tool = registry.get(name)
        if (!tool) return failure("工具未开放")
        const snapshot = snapshotExecution(execution)
        if (!snapshot.ok) return snapshot
        const scope = snapshot.data
        try {
          signal.throwIfAborted()
          const parsed = tool.parseInput(args)
          if (!parsed.ok) return parsed
          const input = toJsonValue(parsed.data)
          if (!input.ok) return input
          const inputKey = await inputKeyFor(name, input.data)
          if (execution?.denied?.includes(inputKey)) return failure("用户已拒绝相同操作")
          signal.throwIfAborted()
          if (registry.get(name) !== tool || !isVisible(name, expanded)) return failure("预览期间工具授权已变更")
          const result = tool.guard
            ? parsePreviewResult(await tool.guard.prepare(input.data, signal, scope), name + ".prepare")
            : invocationPreview(name, input.data)
          if (!result.ok) return result
          signal.throwIfAborted()
          if (registry.get(name) !== tool || !isVisible(name, expanded)) return failure("预览期间工具授权已变更")
          const { preview, preconditionToken } = result.data
          const bound = previousToken !== undefined && targetToken(tool, registryId, inputKey, previousToken, scope) === preconditionToken
            ? previousToken : approvalToken(tool, registryId, inputKey, preconditionToken, scope)
          return success({ kind: tool.guard ? "conditional" : "invocation", inputKey, preview, preconditionToken: bound })
        } catch (error) { return failure(describe(error)) }
      },
      async executeApproved(name: string, args: unknown, expectedToken: string, expanded: readonly string[],
        signal: AbortSignal, reportProgress: Progress = () => {}, operationId: string = crypto.randomUUID(),
        execution?: ToolInvocation): Promise<Result<unknown>> {
        const scope = snapshotExecution(execution)
        if (!scope.ok) return scope
        return dispatch(name, args, expanded, signal, reportProgress, operationId, [], () => true, expectedToken, scope.data, execution)
      },
      async execute(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
        reportProgress: Progress = () => {}, operationId: string = crypto.randomUUID(), execution?: ToolInvocation) {
        const scope = snapshotExecution(execution)
        if (!scope.ok) return scope
        return dispatch(name, args, expanded, signal, reportProgress, operationId, [], () => true, undefined, scope.data, execution)
      }
    } satisfies ScopedTools
  }
}
