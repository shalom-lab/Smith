import { fetchWithSignal, ResponseReadError as ModelResponseError, readJson } from "../../kernel/response-stream.js"
export { ResponseReadError as ModelResponseError, readJson, readSseData } from "../../kernel/response-stream.js"
import { z } from "zod"
import { failure, success } from "../../kernel/result.js"
import { maxTimerMs } from "../../interfaces/model.js"
import { waitWithSignal } from "../../kernel/abort.js"
import type { OpenAICompatibleOptions, ModelCatalogAdapter, DiscoveredModel } from "../../interfaces/model.js"
import { abortedRequest, httpErrorKind, modelFailure, transportError } from "../../kernel/model/errors.js"
import type { ModelErrorKind, Result } from "../../interfaces/result.js"

export type { OpenAICompatibleOptions } from "../../interfaces/model.js"

const textField = z.string().nullish()
const modelDirectory = z.object({ data: z.array(z.object({
  id: z.string().trim().min(1), display_name: textField, name: textField
})) })
const providerKinds = new Map<string, ModelErrorKind>([
  ["insufficient_quota", "quota"], ["quota_exceeded", "quota"], ["billing_hard_limit_reached", "quota"],
  ["rate_limit_exceeded", "rate_limit"], ["rate_limit_error", "rate_limit"],
  ["invalid_api_key", "authentication"], ["authentication_error", "authentication"],
  ["permission_denied", "permission"], ["permission_error", "permission"],
  ["unsupported_parameter", "protocol"], ["unsupported_protocol", "protocol"],
  ["invalid_request_error", "invalid_request"], ["context_length_exceeded", "invalid_request"],
  ["invalid_value", "invalid_request"], ["unsupported_value", "invalid_request"], ["unknown_parameter", "invalid_request"],
  ["missing_required_parameter", "invalid_request"], ["invalid_function_parameters", "invalid_request"],
  ["invalid_json_schema", "invalid_request"], ["invalid_model", "invalid_request"], ["model_not_found", "invalid_request"],
  ["unsupported_model", "invalid_request"], ["model_not_supported", "invalid_request"], ["server_error", "server"]
])

const parameterNames = new Set([
  "model", "input", "messages", "tools", "tool_choice", "temperature", "top_p", "stream", "store",
  "max_tokens", "max_completion_tokens", "max_output_tokens", "reasoning", "effort", "include",
  "function", "parameters", "name", "type", "strict", "content", "role", "tool_call_id", "call_id",
  "response_format", "json_schema", "schema", "reasoning_effort", "text", "format", "image_url", "detail"
])

/** Providers may echo prompts, credentials or URLs in any field. Only expose known protocol vocabulary. */
function diagnosticInfo(payload: unknown) {
  const envelope = z.object({ error: z.object({
    code: textField.catch(undefined), type: textField.catch(undefined), param: textField.catch(undefined), message: textField.catch(undefined)
  }) }).safeParse(payload)
  if (!envelope.success) return { hint: "" }
  const { code, type, param, message } = envelope.data.error
  const hints: string[] = []
  const category = [code, type].find((v): v is string => typeof v === "string" && providerKinds.has(v))
  if (category) hints.push(category)
  if (typeof param === "string" && param.length <= 120) {
    const path = /^[a-z_]+(?:\[\d{1,4}\]|\.\d{1,4}|\.[a-z_]+)*$/
    const names = param.match(/[a-z_]+/g)
    if (path.test(param) && names?.every(name => parameterNames.has(name))) hints.push("参数 " + param)
  }
  // Some endpoints only identify a protocol mismatch in their prose. Emit a fixed local label.
  const mismatch = !!message && /not a chat model|only supported (?:in|on|by|with) (?:the )?(?:v1\/|\/v1\/)?responses\b|not supported in the (?:v1\/|\/v1\/)?chat\/completions endpoint/i.test(message)
  if (mismatch) hints.push("服务端提示所用接口不兼容")
  const kind = mismatch ? "protocol" : providerKinds.get(code ?? "") ?? providerKinds.get(type ?? "")
  return { hint: hints.length ? "：" + hints.join("，") : "", kind }
}

export function safeProviderDiagnostic(payload: unknown): string {
  return diagnosticInfo(payload).hint
}

/** Provider codes are evidence even in a 200 JSON or SSE error envelope. */
export function providerFailure(payload: unknown, message = "模型请求失败", status?: number) {
  const { kind, hint } = diagnosticInfo(payload)
  const http = httpErrorKind(status ?? 0)
  // Prefer definitive HTTP statuses over speculative or generic payload labels.
  if (http === "authentication" || http === "permission" || http === "proxy" || http === "timeout")
    return modelFailure(http, message + hint, status)
  const specific = kind === "invalid_request" && http !== "unknown" ? http : kind
  return modelFailure(specific ?? http, message + hint, status)
}

export function hasProviderError(payload: unknown) {
  return !!payload && typeof payload === "object" && "error" in payload && payload.error != null
}

async function readProviderDiagnostic(response: Response, signal: AbortSignal): Promise<unknown> {
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  if (mediaType !== "application/json" && !mediaType?.endsWith("+json")) {
    void response.body?.cancel().catch(() => {})
    return ""
  }
  try {
    // Preserve the HTTP status even if an error document stalls or is malformed.
    const active = AbortSignal.any([signal, AbortSignal.timeout(1000)])
    return await readJson(response, active, 16_384)
  } catch { return "" }
}

export function isEventStream(response: Response, requested: boolean): boolean {
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  return mediaType === "text/event-stream" || (requested && mediaType !== "application/json" && !mediaType?.endsWith("+json"))
}

export abstract class OpenAITransport implements ModelCatalogAdapter {
  constructor(protected readonly options: OpenAICompatibleOptions) {}

  listModels(signal: AbortSignal): Promise<Result<DiscoveredModel[]>> {
    return this.request("/models", signal, async (response, active) => {
      const payload = await readJson(response, active)
      if (hasProviderError(payload)) return providerFailure(payload)
      const catalog = modelDirectory.safeParse(payload)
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

  protected async request<T>(path: "/chat/completions" | "/responses" | "/models" | "/embeddings", signal: AbortSignal,
    read: (response: Response, signal: AbortSignal) => Promise<Result<T>>, makeBody?: () => string): Promise<Result<T>> {
    let phase: "setup" | "fetch" | "response" = "setup"
    try {
      signal.throwIfAborted()
      if (this.options.timeoutMs !== undefined) {
        if (!Number.isSafeInteger(this.options.timeoutMs) || this.options.timeoutMs < 1 || this.options.timeoutMs > maxTimerMs) {
          return modelFailure("configuration", "模型服务超时配置无效")
        }
        signal = AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs)])
      }
      // Freeze the validated request before an asynchronous credential lookup can yield to the host.
      const body = makeBody?.()
      let key: string | undefined
      try { key = await waitWithSignal(signal, () => this.options.getApiKey?.(signal)) }
      catch {
        signal.throwIfAborted()
        return modelFailure("configuration", "无法读取模型服务凭据")
      }
      signal.throwIfAborted()
      const headers = new Headers(makeBody ? { "Content-Type": "application/json" } : { Accept: "application/json" })
      if (key) headers.set("Authorization", "Bearer " + key)
      const url = new URL(this.options.baseUrl)
      url.pathname = url.pathname.replace(/\/+$/, "") + path
      const init: RequestInit = makeBody ? { method: "POST", body } : { method: "GET", cache: "no-store" }
      phase = "fetch"
      const response = await fetchWithSignal(this.options.fetch ?? globalThis.fetch, url, signal, { ...init, headers })
      phase = "response"
      if (!response.ok) {
        const diagnostic = await readProviderDiagnostic(response, signal)
        signal.throwIfAborted()
        return providerFailure(diagnostic, `模型服务返回 HTTP ${response.status}（${path}）`, response.status)
      }
      const result = await read(response, signal)
      signal.throwIfAborted()
      return result.ok || result.errorKind ? result : { ...result, errorKind: "invalid_response" }
    } catch (error) {
      if (signal.aborted) return abortedRequest(signal)
      if (error instanceof ModelResponseError && phase !== "fetch")
        return modelFailure(phase === "setup" ? "invalid_request" : "invalid_response", error.message)
      const { kind, details } = transportError(error)
      if (details || kind !== "unknown")
        return modelFailure(kind, "模型服务网络请求失败" + (details ? "：" + details : ""))
      if (phase === "fetch") return modelFailure("unknown", "模型服务网络请求失败，请检查网络连接及代理设置")
      if (phase === "response") return modelFailure(error instanceof SyntaxError || error instanceof z.ZodError ? "invalid_response" : "unknown",
        "读取模型响应失败，请检查响应格式或网络连接")
      return modelFailure("configuration", "无法构造模型请求，请检查服务地址、参数和凭据格式")
    }
  }
}
