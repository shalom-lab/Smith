import { emitSafely } from "../core/events.js"
import { persistInterruption } from "./interruption.js"
import { saveSession } from "./session-io.js"
import type { AgentEvent, EventOrigin, EventSink } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { ToolCall } from "../interfaces/model.js"
import type { Delegation } from "../interfaces/orchestration.js"
import type { ToolScope, ExecutionScope, ToolInvocation, ScopedTools } from "../interfaces/tools.js"
import type { ContextUsageSnapshot, Session, SessionStore } from "../interfaces/session.js"

/**
 * Shared runtime facade passed into approval / input queue / builtins helpers.
 * Keeps extraction modules free of AgentRuntime while avoiding per-module *Deps bags.
 */
export type RuntimeServices = {
  readonly mode: import("../interfaces/session.js").AgentMode
  readonly sessionId: string
  readonly sessions: SessionStore
  readonly tools: ScopedTools
  readonly events?: EventSink
  readonly allowAskUser?: boolean
  readonly allowToolDiscovery?: boolean
  readonly delegation?: Delegation
  origin: EventOrigin | undefined
  startedTask?: string
  onActiveCheckpoint?: () => void
  wakeAfterOwner: () => void
}

export function persistInterruptionWithServices(services: RuntimeServices, state: Session): Promise<Result<void>> {
  return persistInterruption(state, {
    sessions: services.sessions,
    sessionId: services.sessionId,
    save: snapshot => saveSession(services, snapshot)
  })
}

/** Keep the legacy alias for hosts implementing ScopedTools directly. */
export function executionScope(services: RuntimeServices, taskId: string, toolScope?: ToolScope): ExecutionScope {
  return { sessionId: services.sessionId, taskId, executionId: taskId, ...(toolScope && { toolScope }) }
}

export function toolInvocation(services: RuntimeServices, state: Session, call: ToolCall): ToolInvocation {
  return { ...executionScope(services, state.taskId!, state.toolScope), denied: state.denied,
    onStart: () => emitToolEvent(services, "tool_start", call, call.name) }
}

export type RuntimeEventSource = Pick<RuntimeServices, "sessionId" | "events" | "origin">

export function emitRuntimeEvent(services: RuntimeEventSource, event: AgentEvent): void {
  emitSafely(services.events, event, services.origin)
}

export function emitRuntime(
  services: RuntimeEventSource,
  type: Extract<AgentEvent, { sessionId: string }>["type"],
  detail: string
): void {
  emitRuntimeEvent(services, { sessionId: services.sessionId, type, detail } as AgentEvent)
}

export function emitContextReady(
  services: RuntimeEventSource,
  detail: string,
  contextUsage: ContextUsageSnapshot | null | undefined
): void {
  emitRuntimeEvent(services, {
    type: "context_ready",
    sessionId: services.sessionId,
    detail,
    contextUsage
  })
}

export function emitToolEvent(
  services: RuntimeEventSource,
  type: "tool_call" | "tool_start" | "tool_progress",
  call: ToolCall,
  detail: string
): void {
  emitRuntimeEvent(services, { sessionId: services.sessionId, type, callId: call.id, detail })
}
