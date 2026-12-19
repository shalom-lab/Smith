import { EventBus } from "./kernel/events.js"
import { AgentRuntime } from "./kernel/runtime/agent.js"
import { MemorySessions } from "./session/store.js"
import { ToolRegistry } from "./kernel/tools/registry.js"
import { attachLogger } from "./kernel/logging/attach.js"
import { failure, success } from "./kernel/result.js"
import { bindingRoute } from "./kernel/runtime/model.js"
import { sameRoute } from "./kernel/session/route.js"
import type { RuntimeSessionOptions, SessionModels } from "./interfaces/runtime.js"
import type { Logger } from "./interfaces/logging.js"
import type { ToolAccess } from "./interfaces/tools.js"
import type { ModelBinding } from "./interfaces/model.js"
import type { SessionStore } from "./interfaces/persistence.js"

export type { SessionModels } from "./interfaces/runtime.js"

/** 宿主创建 Smith 时装配的共享依赖。currentModel 提供默认模型，也可以传入仓库、工具注册表和日志。 */
export interface SmithOptions {
  currentModel(): ModelBinding
  sessionModels?: SessionModels
  sessions?: SessionStore
  events?: EventBus
  registry?: ToolRegistry
  logger?: Logger
  onLogFailure?: (message: string) => void
}

/**
 * 打开某个会话时使用的配置。sessionId 指向对话，本次的系统提示、权限和模型选择在这里给出。
 * tools 由 registry.access(rules, policy) 构建，省略时不开放任何业务工具。
 */
export interface SmithSessionOptions extends RuntimeSessionOptions {
  tools?: ToolAccess
  /** 每个任务默认允许的步数，默认 16。 */
  maxSteps?: number
  currentModel?: () => ModelBinding
}

const noTools: ToolAccess = { tools: {}, allowNetwork: false, allowDelete: false }

/** One composition root per host. Each open call creates an independent execution controller. */
export class Smith {
  readonly events: EventBus
  readonly sessions: SessionStore
  readonly registry: ToolRegistry
  private readonly detachLogger?: () => void

  constructor(private readonly options: SmithOptions) {
    this.events = options.events ?? new EventBus()
    this.sessions = options.sessions ?? new MemorySessions(this.events)
    this.registry = options.registry ?? new ToolRegistry(this.events)
    if (options.logger) this.detachLogger = attachLogger(this.events, options.logger, options.onLogFailure)
  }

  open({ tools = noTools, currentModel, maxSteps = 16, ...session }: SmithSessionOptions) {
    const models = this.options.sessionModels
    const requireExisting = session.requireExisting ?? models?.directory.requireExisting
    const runtime = { ...session, ...(requireExisting !== undefined && { requireExisting }),
      maxSteps, sessions: this.sessions, events: this.events, catalog: this.registry, tools }
    if (!models || currentModel) return new AgentRuntime({ ...runtime, currentModel: currentModel ?? this.options.currentModel })
    return new AgentRuntime({ ...runtime, resolveModel: async (signal, route) => {
      if (!route) return this.resolveSessionModel(session.sessionId, signal)
      if (sameRoute(bindingRoute(this.model()), route)) return success(this.model())
      const { providerId, modelName } = route
      const binding = await models.resolve({ providerId, modelName }, signal)
      if (!binding.ok) return binding
      if (binding.data.model.providerId !== providerId || binding.data.model.modelName !== modelName)
        return failure("模型绑定与当前会话选择不一致")
      return binding
    } })
  }

  async resolveSessionModel(sessionId: string, signal: AbortSignal) {
    const models = this.options.sessionModels
    if (!models) return success(this.model())
    const selected = await models.directory.getModel(sessionId)
    if (!selected.ok) return selected
    if (!selected.data) return success(this.model())
    const binding = await models.resolve(selected.data, signal)
    if (!binding.ok) return binding
    return sameRoute(bindingRoute(binding.data), selected.data) ? binding : failure("模型绑定与当前会话选择不一致")
  }

  model() { return this.options.currentModel() }
  close() { this.detachLogger?.() }
}
