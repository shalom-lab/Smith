import { z } from "zod"
import { failure, success } from "../../kernel/result.js"
import { maxTimerMs, waitWithSignal } from "../../kernel/abort.js"
import type { ModelCatalogAdapter, DiscoveredModel } from "../../interfaces/model.js"
import type { Result } from "../../interfaces/result.js"

/** 创建 OpenAI 协议适配器时使用的连接设置，包括 API 地址、鉴权方式、超时和流式选项。 */
export interface OpenAICompatibleOptions {
  /** 服务的 API 根地址，例如 https://api.openai.com/v1。 */
  baseUrl: string
  modelName?: string
  getApiKey?: (signal: AbortSignal) => string | undefined | Promise<string | undefined>
  fetch?: typeof fetch
  timeoutMs?: number
  /** 控制是否流式接收回复。省略时，如果调用方要求逐段文字，默认启用流式接收。 */
  stream?: boolean
  /** 在 Chat Completions 的流式请求中要求服务返回用量。官方 OpenAI 地址默认启用。 */
  includeStreamUsage?: boolean
  maxTokensField?: "max_completion_tokens" | "max_tokens"
}


const textField = z.string().nullish()
const modelDirectory = z.object({ data: z.array(z.object({
  id: z.string().trim().min(1), display_name: textField, name: textField
})) })
const transportCodes = new Map<string, string>([
  ["ENOTFOUND", "DNS 找不到主机"], ["EAI_AGAIN", "DNS 暂时无法解析主机"],
  ["ENETUNREACH", "网络不可达"], ["EHOSTUNREACH", "主机不可达"],
  ["ECONNREFUSED", "连接被拒绝"], ["ECONNRESET", "连接被重置"],
  ["ETIMEDOUT", "网络连接超时"], ["UND_ERR_CONNECT_TIMEOUT", "建立连接超时"],
  ["UND_ERR_HEADERS_TIMEOUT", "等待响应头超时"], ["UND_ERR_BODY_TIMEOUT", "读取响应超时"],
  ["UND_ERR_SOCKET", "网络连接意外关闭"], ["EACCES", "网络访问被拒绝"], ["EPERM", "网络访问被拒绝"],
  ["CERT_HAS_EXPIRED", "TLS 证书已过期"], ["ERR_TLS_CERT_ALTNAME_INVALID", "TLS 证书主机名不匹配"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "无法验证 TLS 证书链"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "缺少受信任的 TLS 签发证书"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "TLS 证书为自签名"], ["SELF_SIGNED_CERT_IN_CHAIN", "TLS 证书链含自签名证书"]
])

/** The error graph may contain credentials, URLs and request bodies. Only return known transport codes. */
function networkDetails(error: unknown): string {
  const pending = [error]
  const seen = new Set<object>()
  const details = new Set<string>()
  while (pending.length) {
    const cause = pending.pop()
    if (typeof cause !== "object" || cause === null || seen.has(cause)) continue
    seen.add(cause)
    if ("code" in cause && typeof cause.code === "string") {
      const label = transportCodes.get(cause.code)
      if (label) details.add(label + " (" + cause.code + ")")
    }
    if ("cause" in cause) pending.push(cause.cause)
    if ("errors" in cause && Array.isArray(cause.errors)) {
      for (const nested of cause.errors) pending.push(nested)
    }
  }
  return [...details].join("；")
}

export class ModelResponseError extends Error {}

async function* responseChunks(response: Response, signal: AbortSignal, remaining = Infinity) {
  if (!response.body) throw new ModelResponseError("缺少响应流")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      remaining -= value?.byteLength ?? 0
      if (remaining < 0) throw new ModelResponseError("响应正文过大")
      yield { text: decoder.decode(value, { stream: !done }), done }
      if (done) return
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function readJson(response: Response, signal: AbortSignal, maxBytes?: number): Promise<unknown> {
  const parts: string[] = []
  for await (const { text } of responseChunks(response, signal, maxBytes)) parts.push(text)
  return JSON.parse(parts.join(""))
}

const errorCodes = new Set([
  "invalid_request_error", "unsupported_parameter", "unsupported_value", "invalid_value", "unknown_parameter",
  "missing_required_parameter", "model_not_found", "unsupported_model", "model_not_supported", "invalid_model",
  "invalid_function_parameters", "invalid_json_schema", "context_length_exceeded", "insufficient_quota",
  "rate_limit_exceeded", "invalid_api_key", "authentication_error", "permission_denied", "server_error"
])
const parameterNames = new Set([
  "model", "input", "messages", "tools", "tool_choice", "temperature", "top_p", "stream", "store",
  "max_tokens", "max_completion_tokens", "max_output_tokens", "reasoning", "effort", "include",
  "function", "parameters", "name", "type", "strict", "content", "role", "tool_call_id", "call_id"
])

/** Providers may echo prompts, credentials or URLs in any field. Only expose known protocol vocabulary. */
export function safeProviderDiagnostic(payload: unknown): string {
  const envelope = z.object({ error: z.object({
    code: z.string().nullish(), type: z.string().nullish(), param: z.string().nullish(), message: z.string().nullish()
  }) }).safeParse(payload)
  if (!envelope.success) return ""
  const { code, type, param, message } = envelope.data.error
  const hints: string[] = []
  const category = [code, type].find((v): v is string => typeof v === "string" && errorCodes.has(v))
  if (category) hints.push(category)
  if (typeof param === "string" && param.length <= 120) {
    const path = /^[a-z_]+(?:\[\d{1,4}\]|\.\d{1,4}|\.[a-z_]+)*$/
    const names = param.match(/[a-z_]+/g)
    if (path.test(param) && names?.every(name => parameterNames.has(name))) hints.push("参数 " + param)
  }
  // Some endpoints only identify a protocol mismatch in their prose. Emit a fixed local label.
  if (message && /not a chat model|only supported (?:in|on|by|with) (?:the )?(?:v1\/|\/v1\/)?responses\b|not supported in the (?:v1\/|\/v1\/)?chat\/completions endpoint/i.test(message))
    hints.push("服务端提示所用接口不兼容")
  return hints.length ? "：" + hints.join("，") : ""
}

async function readProviderDiagnostic(response: Response, signal: AbortSignal): Promise<string> {
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  if (mediaType !== "application/json" && !mediaType?.endsWith("+json")) {
    void response.body?.cancel().catch(() => {})
    return ""
  }
  try {
    // Preserve the HTTP status even if an error document stalls or is malformed.
    const active = AbortSignal.any([signal, AbortSignal.timeout(1000)])
    return safeProviderDiagnostic(await readJson(response, active, 16_384))
  } catch { return "" }
}

export function isEventStream(response: Response, requested: boolean): boolean {
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  return mediaType === "text/event-stream" || (requested && mediaType !== "application/json" && !mediaType?.endsWith("+json"))
}

export async function* readSseData(response: Response, signal: AbortSignal): AsyncGenerator<string> {
  let pending = ""
  let data: string[] = []
  const newline = /\r\n|\n|\r/g
  for await (const { text, done } of responseChunks(response, signal)) {
    // Only the trailing CR can combine with the next chunk's first byte.
    newline.lastIndex = pending.endsWith("\r") ? pending.length - 1 : pending.length
    pending += text
    let start = 0
    let separator: RegExpExecArray | null
    while ((separator = newline.exec(pending))) {
      if (!done && separator[0] === "\r" && newline.lastIndex === pending.length) break
      const line = pending.slice(start, separator.index)
      start = newline.lastIndex
      if (line === "data" || line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      if (line || !data.length) continue
      const event = data.join("\n")
      data = []
      yield event
    }
    pending = pending.slice(start)
    if (done && (pending || data.length)) throw new ModelResponseError("模型响应流被截断")
  }
}

export abstract class OpenAITransport implements ModelCatalogAdapter {
  constructor(protected readonly options: OpenAICompatibleOptions) {}

  listModels(signal: AbortSignal): Promise<Result<DiscoveredModel[]>> {
    return this.request("/models", signal, async (response, active) => {
      const catalog = modelDirectory.safeParse(await readJson(response, active))
      if (!catalog.success) return failure("模型目录格式无效", 422)
      const models = new Map<string, DiscoveredModel>()
      for (const entry of catalog.data.data) {
        if (models.has(entry.id)) continue
        const displayName = entry.display_name?.trim() || entry.name?.trim()
        models.set(entry.id, displayName ? { id: entry.id, displayName } : { id: entry.id })
      }
      return success([...models.values()])
    })
  }

  protected async request<T>(path: "/chat/completions" | "/responses" | "/models", signal: AbortSignal,
    read: (response: Response, signal: AbortSignal) => Promise<Result<T>>, makeBody?: () => string): Promise<Result<T>> {
    let timeout: AbortSignal | undefined
    let phase: "setup" | "fetch" | "response" = "setup"
    try {
      signal.throwIfAborted()
      if (this.options.timeoutMs !== undefined) {
        if (!Number.isSafeInteger(this.options.timeoutMs) || this.options.timeoutMs < 1 || this.options.timeoutMs > maxTimerMs) {
          return failure("模型服务超时配置无效")
        }
        timeout = AbortSignal.timeout(this.options.timeoutMs)
        signal = AbortSignal.any([signal, timeout])
      }
      let key: string | undefined
      try { key = await waitWithSignal(signal, () => this.options.getApiKey?.(signal)) }
      catch {
        signal.throwIfAborted()
        return failure("无法读取模型服务凭据")
      }
      signal.throwIfAborted()
      const headers = new Headers(makeBody ? { "Content-Type": "application/json" } : { Accept: "application/json" })
      if (key) headers.set("Authorization", "Bearer " + key)
      const url = new URL(this.options.baseUrl)
      url.pathname = url.pathname.replace(/\/+$/, "") + path
      const init: RequestInit = { redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
        ...(makeBody ? { method: "POST", body: makeBody() } : { method: "GET", cache: "no-store" }) }
      phase = "fetch"
      const response = await waitWithSignal(signal, async () => {
        const received = await (this.options.fetch ?? globalThis.fetch)(url, { ...init, signal, headers })
        if (signal.aborted) {
          void received.body?.cancel().catch(() => {})
          signal.throwIfAborted()
        }
        return received
      })
      phase = "response"
      if (!response.ok) {
        const diagnostic = await readProviderDiagnostic(response, signal)
        signal.throwIfAborted()
        return failure(`模型服务返回 HTTP ${response.status}（${path}）${diagnostic}`, response.status)
      }
      const result = await read(response, signal)
      signal.throwIfAborted()
      return result
    } catch (error) {
      if (signal.aborted) return failure(timeout?.aborted && signal.reason === timeout.reason ? "模型请求超时" : "模型请求已取消")
      if (error instanceof ModelResponseError) return failure(error.message)
      const details = networkDetails(error)
      if (details) return failure("模型服务网络请求失败：" + details)
      if (phase === "fetch") return failure("模型服务网络请求失败，请检查网络连接及代理设置")
      if (phase === "response") return failure("读取模型响应失败，请检查响应格式或网络连接")
      return failure("无法构造模型请求，请检查服务地址、参数和凭据格式")
    }
  }
}
