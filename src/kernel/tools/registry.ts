import { emitKernel } from "../events.js"
import { failure, success } from "../result.js"
import { inspectDefinition } from "./definition.js"
import { buildAccess, permitsTool } from "./access.js"
import { createDispatcher } from "./dispatch.js"
import { smithToolCategories } from "./categories.js"
import type { EventSink } from "../../interfaces/events.js"
import type { Result } from "../../interfaces/result.js"
import type { ToolSpec } from "../../interfaces/model.js"
import {
  toolCategorySchema, type ToolAccess, type ToolCatalog, type ToolCategory, type ToolDefinition, type ToolDispatcher,
  type ToolGrantRules, type ToolInfo, type ToolPolicy, type ToolRegistration, type ToolSource
} from "../../interfaces/tools.js"

/** 由分发器提供、不进入目录的工具名。 */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["search_tools", "expand_tool", "ask_user", "spawn_agent"])

/** 目录中的一次注册。重新注册同名工具会得到新的 registrationId，旧授权随之失效。 */
export interface RegisteredTool {
  readonly def: ToolDefinition
  readonly category: ToolCategory
  readonly source: ToolSource
  readonly registrationId: string
  readonly spec: ToolSpec
  readonly connection?: AbortSignal
}

export class ToolRegistry implements ToolCatalog {
  private readonly entries = new Map<string, RegisteredTool>()
  private readonly connections = new WeakSet<AbortSignal>()
  constructor(private readonly events?: EventSink) {}

  /** 从输入与输出 Schema 推导处理函数的参数和返回类型。 */
  register<A, R>(def: ToolDefinition<A, R>, registration?: ToolRegistration): Result<void> {
    return this.install([def], registration)
  }

  /** 按工具分别推导参数。整组一起安装，任一项不合格时不修改目录。 */
  registerGroup<Args extends readonly unknown[]>({ tools, ...registration }: ToolRegistration & {
    tools: { [K in keyof Args]: ToolDefinition<Args[K]> }
  }): Result<{ dispose(): void }> {
    if (!Array.isArray(tools) || !tools.length) return failure("工具组不能为空", 400)
    const owner = new AbortController()
    const connection = registration.connection ? AbortSignal.any([owner.signal, registration.connection]) : owner.signal
    const result = this.install(tools, { ...registration, connection })
    return result.ok ? success({ dispose: () => owner.abort() }) : result
  }

  private install(defs: readonly ToolDefinition[], registration: ToolRegistration = {}): Result<void> {
    const { connection } = registration
    if (connection?.aborted) return failure("工具所属连接已关闭")
    const names = new Set(this.entries.keys())
    const installed: RegisteredTool[] = []
    for (const def of defs) {
      const spec = inspectDefinition(def)
      if (!spec.ok) return spec
      if (RESERVED_TOOL_NAMES.has(def.name) || names.has(def.name)) return failure("工具名称重复或已保留：" + def.name)
      if (def.category && registration.category && def.category !== registration.category)
        return failure("工具与工具组的分类不一致：" + def.name, 400)
      const category = def.category ?? registration.category ?? smithToolCategories.other
      if (!toolCategorySchema.safeParse(category).success) return failure("工具分类无效：" + def.name, 400)
      names.add(def.name)
      installed.push({ def: Object.freeze({ ...def, ...(def.capabilities && { capabilities: Object.freeze([...def.capabilities]) }) }), category, spec: spec.data, registrationId: crypto.randomUUID(),
        source: structuredClone(registration.source ?? { kind: "local" }), ...(connection && { connection }) })
    }
    if (connection && !this.connections.has(connection)) {
      this.connections.add(connection)
      connection.addEventListener("abort", () => {
        const expired = [...this.entries.values()].filter(tool => tool.connection === connection)
        for (const tool of expired) this.entries.delete(tool.def.name)
        for (const tool of expired) emitKernel(this.events, { type: "tool_unregistered", detail: tool.def.name })
      }, { once: true })
    }
    for (const tool of installed) this.entries.set(tool.def.name, tool)
    for (const tool of installed) if (this.entries.get(tool.def.name) === tool) emitKernel(this.events, { type: "tool_registered", detail: tool.def.name })
    return success(undefined)
  }

  unregister(name: string): Result<void> {
    if (!this.entries.delete(name)) return failure("工具尚未注册", 404)
    emitKernel(this.events, { type: "tool_unregistered", detail: name })
    return success(undefined)
  }

  get(name: string): RegisteredTool | undefined { return this.entries.get(name) }

  list(category?: ToolCategory): ToolInfo[] {
    return [...this.entries.values()].filter(tool => category === undefined || tool.category === category).map(toolInfo)
  }

  describe(name: string): ToolInfo | undefined {
    const tool = this.entries.get(name)
    return tool && toolInfo(tool)
  }

  /** 按授权规则为一个任务构建授权。结果是纯数据，可以保存或传给子任务。 */
  access(rules: ToolGrantRules, policy?: ToolPolicy): Result<ToolAccess> {
    return buildAccess(this.entries.values(), rules, policy)
  }

  /** 一个任务的工具入口。local 是运行时按会话提供的工具，默认常驻并允许。 */
  dispatcher(access: ToolAccess, local: readonly ToolDefinition[] = []): Result<ToolDispatcher> {
    if (access.planOnly || !access.allowNetwork || !access.allowDelete) {
      const original = access.tools
      const tools = Object.create(null)
      for (const name of Object.keys(access.tools)) {
        const entry = this.get(name)
        if (!entry || !permitsTool(entry, access)) continue
        Object.defineProperty(tools, name, { enumerable: true, get: () => original[name] })
      }
      access = { ...access, tools: Object.freeze(tools) }
    }
    return createDispatcher(this, access, local)
  }
}

export function toolInfo(tool: RegisteredTool): ToolInfo {
  return { name: tool.def.name, description: tool.def.description, category: tool.category,
    source: structuredClone(tool.source), ...(tool.def.title && { title: tool.def.title }),
    capabilities: tool.def.capabilities?.slice() ?? [], approvalKind: tool.def.prepare ? "conditional" : "invocation", readOnly: tool.def.readOnly === true }
}
