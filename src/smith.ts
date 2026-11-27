import { EventBus } from "./core/events.js"
import type { ModelBinding } from "./model/adapter.js"
import { AgentRuntime, type RuntimeOptions } from "./runtime/agent.js"
import { MemorySessions, type SessionStore } from "./session/store.js"
import { ToolRegistry, type Grant } from "./tools/registry.js"
import { attachLogger, type Logger } from "./logging/logger.js"

export interface SmithOptions {
  currentModel(): ModelBinding
  sessions?: SessionStore
  events?: EventBus
  registry?: ToolRegistry
  logger?: Logger
  onLogFailure?: (message: string) => void
}

export interface SmithSessionOptions {
  sessionId: string
  systemPrompt: string
  grants?: Pick<ReadonlyMap<string, Grant>, "get">
  allowNetwork?: boolean
  allowDelete?: boolean
  buildContext?: RuntimeOptions["buildContext"]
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
    return new AgentRuntime({ ...session, maxModelRequests, sessions: this.sessions, events: this.events,
      currentModel: currentModel ?? this.options.currentModel, tools: this.registry.scope(grants, { allowNetwork, allowDelete }) })
  }

  model() { return this.options.currentModel() }
  close() { this.detachLogger?.() }
}
