import type { Message } from "../../interfaces/model.js"
export type { ToolSpec, ToolCall, Message, Reply, TokenUsage, ModelConfig, ModelRequest, LLMAdapter,
  DiscoveredModel, ModelCatalogAdapter, ModelBinding } from "../../interfaces/model.js"

/** Only independent user input starts a new conversation turn. */
export function startsTurn(message: Message) {
  return message.role === "user" && !message.steer && !message.retry
}

/** Expose tool semantics on the wire; notification policy belongs to the host transcript. */
export function modelMessage(message: Message) {
  if (message.role !== "tool") return message
  const { ok, code, data, msg } = message.result
  return { ...message, result: { ok, code, data, msg } }
}
