import { EventBus } from "./core/events.js"
import type { ModelBinding } from "./model/adapter.js"
import { AgentRuntime, type RuntimeOptions } from "./runtime/agent.js"
import { MemorySessions, type SessionStore } from "./session/store.js"
import type { InputRoute } from "./session/inbox.js"
import { ToolRegistry, type ToolGrants } from "./tools/registry.js"
import { attachLogger, type Logger } from "./logging/logger.js"
import { failure, success, type Result } from "./core/result.js"
import type { ChatSessionManager } from "./session/manager.js"
import type { ProviderSelection } from "./config/providers.js"

/** Host-owned adapters for the model IDs kept by a session directory. */
export interface SessionModels {
  directory: Pick<ChatSessionManager, "getModel"> & { readonly requireExisting?: boolean }
  resolve(selection: ProviderSelection, signal: AbortSignal): Result<ModelBinding> | Promise<Result<ModelBinding>>
}

export interface SmithOptions {
  currentModel(): ModelBinding
  sessionModels?: SessionModels
  sessions?: SessionStore
  events?: EventBus
  registry?: ToolRegistry
  logger?: Logger
  onLogFailure?: (message: string) => void
}

export interface SmithSessionOptions {
  sessionId: string
  systemPrompt: string
  /** Open a previously created session. A deleted snapshot cannot be recreated by this handle. */
  requireExisting?: boolean
  /** The provider and model shown by the host when the user authorized this action. */
  expectedModel?: InputRoute
  grants?: ToolGrants
  allowNetwork?: boolean
  allowDelete?: boolean
  buildContext?: RuntimeOptions["buildContext"]
  contextSections?: RuntimeOptions["contextSections"]
  captureToolScope?: RuntimeOptions["captureToolScope"]
  maxModelRequests?: number
  currentModel?: () => ModelBinding
  agentId?: string
  traceId?: string
  subTraceId?: string
  abortSignal?: AbortSignal
  allowAskUser?: boolean
  delegation?: RuntimeOptions["delegation"]
}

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

  open({ grants = new Map(), currentModel, maxModelRequests = 16, allowNetwork, allowDelete, ...session }: SmithSessionOptions) {
    const models = this.options.sessionModels
    const runtime = { ...session, requireExisting: session.requireExisting ?? models?.directory.requireExisting,
      maxModelRequests, sessions: this.sessions, events: this.events,
      tools: this.registry.scope(grants, { allowNetwork, allowDelete }) }
    if (!models || currentModel) return new AgentRuntime({ ...runtime, currentModel: currentModel ?? this.options.currentModel })
    return new AgentRuntime({ ...runtime, resolveModel: async signal => {
      const selected = await models.directory.getModel(session.sessionId)
      signal.throwIfAborted()
      if (!selected.ok) return selected
      if (!selected.data) return success(this.model())
      const { providerId, modelName } = selected.data
      const binding = await models.resolve({ providerId, modelName }, signal)
      if (!binding.ok) return binding
      if (binding.data.model.providerId !== providerId || binding.data.model.modelName !== modelName)
        return failure("模型绑定与当前会话选择不一致")
      return binding
    } })
  }

  model() { return this.options.currentModel() }
  close() { this.detachLogger?.() }
}
