import type { AgentEvent, AgentStandardEvent, EventOrigin, EventSink, HostEvent, KernelEvent } from "../interfaces/events.js"
export type { AgentEvent, AgentStandardEvent, EventOrigin, EventSink, HostEvent, KernelEvent } from "../interfaces/events.js"

/** Notify observers after a commit. A custom sink can throw or return a rejected promise. */
export function emitSafely(sink: EventSink | undefined, event: AgentEvent, origin?: EventOrigin): void {
  try {
    const pending: unknown = sink?.emit(event, origin)
    if (pending != null) void Promise.resolve(pending).catch(() => {})
  } catch { /* Observers cannot roll back a committed mutation. */ }
}

export function emitKernel(sink: EventSink | undefined, event: KernelEvent, origin?: EventOrigin): void {
  emitSafely(sink, event, origin)
}

export function emitHost(sink: EventSink | undefined, event: HostEvent, origin?: EventOrigin): void {
  emitSafely(sink, event, origin)
}

const kernelCategories = {
  tool_registered: "status_change", tool_unregistered: "status_change",
  error: "error", stopped: "status_change", task_started: "status_change", suspended: "status_change",
  context_ready: "think",
  model_start: "status_change", model_end: "status_change", model_delta: "message", done: "message", output_truncated: "message",
  tool_call: "tool_call", tool_start: "tool_call", tool_progress: "tool_call", tool_result: "tool_call"
} as const satisfies Record<KernelEvent["type"], AgentStandardEvent["type"]>

const hostCategories = {
  session_pin_changed: "status_change", session_archive_changed: "status_change",
  config_changed: "status_change", prompts_changed: "status_change", providers_changed: "status_change",
  default_model_changed: "status_change", projects_changed: "status_change", workspace_files_changed: "status_change",
  session_saved: "status_change", session_error: "error", session_model_changed: "status_change", input_queue_changed: "status_change",
  session_project_changed: "status_change", session_workspaces_changed: "status_change", memory_changed: "status_change",
  session_created: "status_change", session_renamed: "status_change", session_cleared: "status_change", session_deleted: "status_change"
} as const satisfies Record<HostEvent["type"], AgentStandardEvent["type"]>

const categories = { ...kernelCategories, ...hostCategories }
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
          : detail.type === "model_end" && detail.usage
            ? listener({ ...detail, usage: { ...detail.usage } }, { ...standard, usage: { ...detail.usage } })
            : listener({ ...detail }, { ...standard })
        if (pending != null && (typeof pending === "object" || typeof pending === "function")) {
          void Promise.resolve(pending).catch(() => {})
        }
      } catch { /* An observer cannot interrupt the runtime. */ }
    }
  }
}
