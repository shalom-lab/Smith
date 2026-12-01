import type { ContextUsageSnapshot } from "../session/context-usage.js"

export type AgentEvent =
  | { type: "tool_registered" | "tool_unregistered"; detail: string }
  | { type: "workspace_files_changed"; workspaceId: string; detail: string }
  | { type: "config_changed" | "prompts_changed" | "providers_changed" | "default_model_changed" | "projects_changed"; detail: string }
  | { sessionId: string; type: "context_ready"; detail: string; contextUsage?: ContextUsageSnapshot | null }
  | { sessionId: string; type: "waiting_user_reply" | "waiting_approval" | "done" | "output_truncated" | "model_capabilities" | "model_start" | "model_delta" | "model_end" | "error" | "stopped"; detail: string }
  | { sessionId: string; type: "session_loaded" | "session_saved" | "session_error" | "session_model_changed"
      | "session_created" | "session_renamed" | "session_cleared" | "session_deleted"; detail: string }
  | { sessionId: string; type: "notes_changed"; detail: "saved" | "cleared" }
  | { sessionId: string; type: "tool_call" | "tool_progress"; callId: string; detail: string }
  | { sessionId: string; type: "tool_result"; callId: string; detail: string; code: number }
export interface EventOrigin { agentId: string; traceId: string; subTraceId?: string }
export interface AgentStandardEvent extends EventOrigin {
  contextUsage?: ContextUsageSnapshot | null
  sessionId?: string
  callId?: string
  type: "think" | "message" | "tool_call" | "error" | "status_change"
  content: string
  isInnerThought: boolean
  timestamp: number
  phase: AgentEvent["type"]
}
export interface EventSink { emit(event: AgentEvent, origin?: EventOrigin): void }

/** Notify observers after a commit. A custom sink can throw or return a rejected promise. */
export function emitSafely(sink: EventSink | undefined, event: AgentEvent, origin?: EventOrigin): void {
  try {
    const pending: unknown = sink?.emit(event, origin)
    if (pending != null) void Promise.resolve(pending).catch(() => {})
  } catch { /* Observers cannot roll back a committed mutation. */ }
}

const categories = {
  config_changed: "status_change", prompts_changed: "status_change", providers_changed: "status_change",
  default_model_changed: "status_change", projects_changed: "status_change", workspace_files_changed: "status_change",
  tool_registered: "status_change", tool_unregistered: "status_change", session_loaded: "status_change", session_saved: "status_change",
  session_model_changed: "status_change", notes_changed: "status_change", session_error: "error", error: "error", stopped: "status_change", waiting_user_reply: "status_change",
  session_created: "status_change", session_renamed: "status_change", session_cleared: "status_change", session_deleted: "status_change",
  waiting_approval: "status_change",
  model_capabilities: "status_change",
  context_ready: "think",
  model_start: "status_change", model_end: "status_change", model_delta: "message", done: "message", output_truncated: "message",
  tool_call: "tool_call", tool_progress: "tool_call", tool_result: "tool_call"
} as const satisfies Record<AgentEvent["type"], AgentStandardEvent["type"]>
export class EventBus implements EventSink {
  private listeners = new Map<(event: AgentEvent, standard: AgentStandardEvent) => unknown, symbol>()
  subscribe(listener: (event: AgentEvent, standard: AgentStandardEvent) => unknown) {
    const registration = this.listeners.get(listener) ?? Symbol()
    this.listeners.set(listener, registration)
    return () => this.listeners.get(listener) === registration && this.listeners.delete(listener)
  }
  subscribeStandard(listener: (event: AgentStandardEvent) => unknown) {
    return this.subscribe((_detail, standard) => listener(standard))
  }
  emit(event: AgentEvent, origin?: EventOrigin) {
    const detail = { ...event }
    const sessionId = "sessionId" in event ? event.sessionId : undefined
    const standard: AgentStandardEvent = {
      agentId: origin?.agentId ?? "host", traceId: origin?.traceId ?? crypto.randomUUID(),
      ...(origin?.subTraceId && { subTraceId: origin.subTraceId }),
      sessionId, callId: "callId" in event ? event.callId : undefined,
      phase: event.type, type: categories[event.type], content: event.detail,
      isInnerThought: event.type === "context_ready", timestamp: Date.now()
    }
    // Render callbacks can replace their subscriptions. New listeners start with the next event.
    for (const [listener, registration] of [...this.listeners]) {
      if (this.listeners.get(listener) !== registration) continue
      try {
        const pending = detail.type === "context_ready" && detail.contextUsage !== undefined
          ? listener({ ...detail, contextUsage: structuredClone(detail.contextUsage) },
            { ...standard, contextUsage: structuredClone(detail.contextUsage) })
          : listener({ ...detail }, { ...standard })
        if (pending != null && (typeof pending === "object" || typeof pending === "function")) {
          void Promise.resolve(pending).catch(() => {})
        }
      } catch { /* An observer cannot interrupt the runtime. */ }
    }
  }
}
