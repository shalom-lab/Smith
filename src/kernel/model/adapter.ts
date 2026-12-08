import type { Message } from "../../interfaces/model.js"
export type { ToolSpec, ToolCall, Message, Reply, TokenUsage, ModelConfig, ModelRequest, LLMAdapter,
  DiscoveredModel, ModelCatalogAdapter, ModelBinding } from "../../interfaces/model.js"

/** Expose tool semantics on the wire; notification policy belongs to the host transcript. */
export function modelMessage(message: Message) {
  if (message.role !== "tool") return message
  const { ok, code, data, msg } = message.result
  return { ...message, result: { ok, code, data, msg } }
}
