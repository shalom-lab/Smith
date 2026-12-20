import { EventBus } from "./core/events.js"
import { AgentRuntime } from "./runtime/agent.js"
import { MemorySessions } from "./session/store.js"
import { memoryContext } from "./memory/context.js"
import { MemoryJobs } from "./memory/extraction.js"
import { registerMemoryTools } from "./tools/memory.js"
import { ToolRegistry } from "./tools/registry.js"
import { attachLogger } from "./logging/logger.js"
import { failure, success } from "./core/result.js"
import type { SmithOptions, SmithSessionOptions } from "./interfaces/runtime.js"
import type { SessionStore } from "./interfaces/session.js"

export type { SessionModels, SmithOptions, SmithSessionOptions } from "./interfaces/runtime.js"

/** One composition root per host. Each open call creates an independent execution controller. */
export class Smith {
  readonly events: EventBus
  readonly sessions: SessionStore
  readonly registry: ToolRegistry
  private readonly jobs = new MemoryJobs()
  private readonly detachLogger?: () => void

  constructor(private readonly options: SmithOptions) {
    this.events = options.events ?? new EventBus()
    this.sessions = options.sessions ?? new MemorySessions(this.events)
    this.registry = options.registry ?? new ToolRegistry(this.events)
    if (options.memory) {
      const installed = registerMemoryTools(this.registry, options.memory)
      if (!installed.ok) throw new Error(installed.msg)
    }
    if (options.logger) this.detachLogger = attachLogger(this.events, options.logger, options.onLogFailure)
  }

  open({ grants = new Map(), currentModel, maxModelRequests = 16, allowNetwork, allowDelete, ...session }: SmithSessionOptions) {
    const models = this.options.sessionModels
    const tools = this.registry.scope(grants, { allowNetwork, allowDelete })
    const memory = this.options.memory
    const runtime = { ...session, requireExisting: session.requireExisting ?? models?.directory.requireExisting,
      maxModelRequests, sessions: this.sessions, events: this.events, tools,
      ...(memory && memoryContext(allowNetwork === false ? { ...memory, embedding: undefined, extractor: undefined } : memory,
        this.jobs, this.sessions, session.sessionId, tools, session.contextSections, session.mode === "plan")) }
    if (!models || currentModel) return new AgentRuntime({ ...runtime, currentModel: currentModel ?? this.options.currentModel })
    return new AgentRuntime({ ...runtime, resolveModel: signal => this.resolveSessionModel(session.sessionId, signal) })
  }

  async resolveSessionModel(sessionId: string, signal: AbortSignal) {
    const models = this.options.sessionModels
    if (!models) return success(this.model())
    let selected = await models.directory.getModel(sessionId)
    signal.throwIfAborted()
    if (!selected.ok) return selected
    if (!selected.data && models.getDefault) {
      selected = await models.getDefault()
      signal.throwIfAborted()
      if (!selected.ok) return selected
    }
    if (!selected.data) return success(this.model())
    const { providerId, modelId } = selected.data
    const binding = await models.resolve({ providerId, modelId }, signal)
    if (!binding.ok) return binding
    if (binding.data.model.providerId !== providerId || binding.data.model.modelId !== modelId)
      return failure("模型绑定与当前会话选择不一致")
    return binding
  }

  model() { return this.options.currentModel() }
  flushMemory() { return this.jobs.flush() }
  close() { this.jobs.close(); this.detachLogger?.() }
}
