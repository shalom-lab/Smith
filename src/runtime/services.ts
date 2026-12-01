import { emitSafely, type AgentEvent, type EventOrigin, type EventSink } from "../core/events.js"
import type { Result } from "../core/result.js"
import type { ToolCall } from "../model/adapter.js"
import type { Delegation } from "../orchestration/protocol.js"
import type { ContextUsageSnapshot } from "../session/context-usage.js"
import type { Session, SessionStore } from "../session/store.js"
import type { ExecutionScope, ScopedTools, ToolScope } from "../tools/registry.js"
import { persistInterruption } from "./interruption.js"
import { saveSession, type SessionIoOptions } from "./session-io.js"

/**
 * Shared runtime facade passed into approval / inbox / builtins helpers.
 * Keeps extraction modules free of AgentRuntime while avoiding per-module *Deps bags.
 */
export type RuntimeServices = {
  readonly sessionId: string
  readonly sessions: SessionStore
  readonly tools: ScopedTools
  readonly events?: EventSink
  readonly allowAskUser?: boolean
  readonly delegation?: Delegation
  origin: EventOrigin | undefined
  startedTask?: string
  onActiveCheckpoint?: () => void
  wakeAfterOwner: () => void
}

export function sessionIoOf(services: RuntimeServices, requireExisting?: boolean): SessionIoOptions {
  return { sessions: services.sessions, sessionId: services.sessionId, requireExisting }
}

export function saveWithServices(services: RuntimeServices, state: Session): Promise<Result<void>> {
  return saveSession(state, sessionIoOf(services), {
    startedTask: services.startedTask,
    onActiveCheckpoint: services.onActiveCheckpoint
  })
}

export function persistInterruptionWithServices(services: RuntimeServices, state: Session): Promise<Result<void>> {
  return persistInterruption(state, {
    sessions: services.sessions,
    sessionId: services.sessionId,
    save: snapshot => saveWithServices(services, snapshot)
  })
}

/** executionId is Session.taskId for the active turn (same value, tool-layer name). */
export function executionScope(services: RuntimeServices, taskId: string, toolScope?: ToolScope): ExecutionScope {
  return { sessionId: services.sessionId, executionId: taskId, ...(toolScope && { toolScope }) }
}

export function emitRuntimeEvent(services: RuntimeServices, event: AgentEvent): void {
  emitSafely(services.events, event, services.origin)
}

export function emitRuntime(
  services: RuntimeServices,
  type: Extract<AgentEvent, { sessionId: string }>["type"],
  detail: string
): void {
  emitRuntimeEvent(services, { sessionId: services.sessionId, type, detail } as AgentEvent)
}

export function emitContextReady(
  services: RuntimeServices,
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
  services: RuntimeServices,
  type: "tool_call" | "tool_progress",
  call: ToolCall,
  detail: string
): void {
  emitRuntimeEvent(services, { sessionId: services.sessionId, type, callId: call.id, detail })
}
