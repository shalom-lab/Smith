import type { Message } from "../../interfaces/model.js"

/** Keep adapter-private replay data out of summaries, visible text and other model connections. */
export function forContinuationScope(message: Message, scope?: string): Message {
  if (message.role !== "assistant" || !message.continuation || message.continuation.scope === scope) return message
  const { continuation: _private, ...visible } = message
  return visible
}
