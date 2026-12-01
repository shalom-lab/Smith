import type { Result } from "../core/result.js"
import type { JsonValue } from "../storage/storage.js"
import type { Budget } from "./context.js"

export interface ToolSpec { name: string; description: string; inputSchema: object }
export interface ToolCall { id: string; name: string; args: unknown }
export type Message =
  | { role: "user"; content: string; steer?: true }
  | { role: "system"; content: string }
  | { role: "assistant"; content: string; stopReason?: "complete" | "length"; calls?: ToolCall[]; continuation?: { scope: string; data: JsonValue } }
  | { role: "tool"; callId: string; result: Result<unknown> }
/** Older adapters omit stopReason for a complete generation. */
export type Reply = Extract<Message, { role: "assistant" }>
export interface ModelConfig {
  readonly providerId: string
  readonly modelName: string
  readonly temperature?: number
  readonly topP?: number
  readonly maxTokens?: number
}
export interface ModelRequest {
  readonly model?: ModelConfig
  readonly messages: readonly Message[]
  readonly tools: readonly ToolSpec[]
}
export interface LLMAdapter {
  generate(request: ModelRequest, signal: AbortSignal, onTextDelta?: (text: string) => void): Promise<Result<Reply>>
  /** Identifies the model connection allowed to receive its private tool continuation. */
  continuationScope?(model?: ModelConfig): string
}
export interface DiscoveredModel {
  readonly id: string
  readonly displayName?: string
}
/** Optional provider capability, usable before choosing a model for generation. */
export interface ModelCatalogAdapter {
  listModels(signal: AbortSignal): Promise<Result<DiscoveredModel[]>>
}
export interface ModelBinding {
  readonly model: ModelConfig
  /** Optional host identity of the destination (for example endpoint and protocol), excluding credentials. */
  readonly routeKey?: string
  readonly adapter: LLMAdapter
  readonly supportsTools: boolean
  readonly budget: Budget
}
