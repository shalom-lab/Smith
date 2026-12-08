import { EventBus } from "./kernel/events.js"
import { AgentRuntime } from "./kernel/runtime/agent.js"
import { MemorySessions } from "./session/store.js"
import { ToolRegistry } from "./kernel/tools/registry.js"
import { attachLogger } from "./host/logging/logger.js"
import { failure, success } from "./kernel/result.js"
import type { SmithOptions, SmithSessionOptions } from "./interfaces/runtime.js"
import type { SessionStore } from "./interfaces/session.js"

export type { SessionModels, SmithOptions, SmithSessionOptions } from "./interfaces/runtime.js"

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
