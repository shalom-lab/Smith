import { OpenAICompatibleAdapter } from "./compatible.js"
import { OpenAIResponsesAdapter } from "./responses.js"
import type { OpenAIProtocol } from "../../interfaces/config.js"
import type { OpenAICompatibleOptions } from "./transport.js"

export { OPENAI_PROTOCOLS, type OpenAIProtocol } from "../../interfaces/config.js"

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
