import { describe } from "../result.js"
import { redactText } from "./redact.js"
import type { EventBus } from "../events.js"
import type { JsonValue } from "../../interfaces/storage.js"
import type { Logger } from "../../interfaces/logging.js"

/** Stream and progress text stays out of diagnostics; only the phase name is recorded. */
export function eventMessage(phase: unknown, message: string): string {
  return phase === "model_delta" || phase === "done" || phase === "output_truncated" || phase === "tool_progress" ? phase : message
}

/** Forward bus events to a logger after redaction. Returns the unsubscribe function. */
export function attachLogger(bus: Pick<EventBus, "subscribe">, logger: Logger,
  onFailure?: (message: string) => unknown): () => void {
  return bus.subscribe((event, standard) => {
    const { agentId, sessionId, traceId, subTraceId, callId, timestamp, phase, type, content } = standard
    // A token stream may split credentials across arbitrary boundaries. The bus still serves
    // the raw stream to UI subscribers; diagnostics record the model_start/end boundary instead.
    if (phase === "model_delta") return
    const failedTool = event.type === "tool_result" && event.code !== 0
    const level = type === "error" || failedTool ? "error" : "info"
    const data: JsonValue = event.type === "tool_result" ? { phase, type, code: event.code } : { phase, type }
    try {
      const message = redactText(eventMessage(phase, content))
      const result = logger.log(level, message, { agentId, sessionId, traceId, subTraceId, callId, timestamp, data })
      if (result) return result.then(
        logged => logged.ok ? undefined : onFailure?.(logged.msg),
        error => onFailure?.(describe(error))
      )
      return undefined
    } catch (error) { return onFailure?.(describe(error)) }
  })
}
