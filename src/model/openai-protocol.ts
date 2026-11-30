import { OpenAICompatibleAdapter, type OpenAICompatibleOptions } from "./openai-compatible.js"
import { OpenAIResponsesAdapter } from "./openai-responses.js"

export const OPENAI_PROTOCOLS = ["responses", "chat-completions"] as const
export type OpenAIProtocol = typeof OPENAI_PROTOCOLS[number]

/** Existing connections without a protocol use Responses on the official API root only. */
export function resolveOpenAIProtocol(baseUrl: string, protocol?: OpenAIProtocol): OpenAIProtocol {
  if (protocol) return protocol
  try {
    const url = new URL(baseUrl)
    if (url.origin === "https://api.openai.com" && url.pathname.replace(/\/+$/, "") === "/v1") return "responses"
  } catch { /* Transport reports invalid addresses when a request is made. */ }
  return "chat-completions"
}

export function createOpenAIAdapter(options: OpenAICompatibleOptions, protocol?: OpenAIProtocol) {
  return resolveOpenAIProtocol(options.baseUrl, protocol) === "responses"
    ? new OpenAIResponsesAdapter(options) : new OpenAICompatibleAdapter(options)
}
