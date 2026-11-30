import { z } from "zod"
import { maxTimerMs, waitWithSignal } from "../core/abort.js"
import { failure, success, type Result } from "../core/result.js"
import type { DiscoveredModel, LLMAdapter, Message, ModelCatalogAdapter, ModelRequest, Reply, ToolCall } from "./adapter.js"

export interface OpenAICompatibleOptions {
  /** API root, for example https://api.openai.com/v1. */
  baseUrl: string
  modelName?: string
  getApiKey?: (signal: AbortSignal) => string | undefined | Promise<string | undefined>
  fetch?: typeof fetch
  timeoutMs?: number
  /** Defaults to streaming when the caller requests text deltas. */
  stream?: boolean
  maxTokensField?: "max_completion_tokens" | "max_tokens"
}

const textField = z.string().nullish()
const modelDirectory = z.object({ data: z.array(z.object({
  id: z.string().trim().min(1), display_name: textField, name: textField
})) })
const callPart = z.object({
  index: z.number().int().nonnegative().optional(), id: z.string().optional(), type: z.literal("function").optional(),
  function: z.object({ name: z.string().optional(), arguments: z.string().optional() }).optional()
})
const message = z.object({
  role: z.literal("assistant").optional(), content: textField, refusal: textField, tool_calls: z.array(callPart).optional()
})
const choices = z.object({ choices: z.array(z.object({
  index: z.literal(0).optional(), message: message.optional(), delta: message.optional(), finish_reason: textField
})).max(1) })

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

class ModelResponseError extends Error {}

function wireMessage(msg: Message) {
  if (msg.role === "tool") return { role: msg.role, tool_call_id: msg.callId, content: JSON.stringify(msg.result) }
  if (msg.role === "assistant" && msg.calls?.length) {
    return { role: msg.role, content: msg.content || null, tool_calls: msg.calls.map(call => ({
      id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) }
    })) }
  }
  return { role: msg.role, content: msg.content }
}

class Completion {
  private content = ""
  private reason?: string
  private readonly calls = new Map<number, { id: string; name: string; args: string }>()

  append(payload: unknown, stream: boolean, onText?: (text: string) => void) {
    const parsed = choices.safeParse(payload)
    if (!parsed.success) throw new ModelResponseError("模型响应格式无效")
    const choice = parsed.data.choices[0]
    if (!choice && stream) return // Optional usage-only chunk.
    const part = stream ? choice?.delta : choice?.message
    if (!choice || !part || this.reason || (!stream && part.role !== "assistant")) throw new ModelResponseError("模型响应缺少有效消息")
    const text = (part.content ?? "") + (part.refusal ?? "")
    this.content += text
    if (text) onText?.(text)
    for (const [position, fragment] of (part.tool_calls ?? []).entries()) {
      const index = stream ? fragment.index : position
      if (index === undefined) throw new ModelResponseError("模型工具调用缺少索引")
      const call = this.calls.get(index) ?? { id: "", name: "", args: "" }
      call.id += fragment.id ?? ""
      call.name += fragment.function?.name ?? ""
      call.args += fragment.function?.arguments ?? ""
      this.calls.set(index, call)
    }
    if (choice.finish_reason != null) this.reason = choice.finish_reason
  }

  finish(): Result<Reply> {
    const reply: Reply = { role: "assistant", content: this.content, stopReason: "complete" }
    if (this.reason === "length") return success({ ...reply, stopReason: "length" })
    if (this.reason !== "stop" && this.reason !== "tool_calls") return failure("模型回复未正常结束")
    if ((this.reason === "tool_calls") !== (this.calls.size > 0)) return failure("模型工具调用与结束标记不一致")
    if (this.calls.size) {
      const calls: ToolCall[] = []
      const ids = new Set<string>()
      for (let index = 0; index < this.calls.size; index++) {
        const call = this.calls.get(index)
        if (!call?.id.trim() || !call.name.trim() || ids.has(call.id)) return failure("模型工具调用标识无效")
        let args: unknown
        try { args = JSON.parse(call.args) } catch { return failure("模型工具参数不是合法 JSON") }
        if (!args || typeof args !== "object" || Array.isArray(args)) return failure("模型工具参数必须为对象")
        ids.add(call.id)
        calls.push({ id: call.id, name: call.name, args })
      }
      reply.calls = calls
    }
    return success(reply)
  }
}

async function* responseChunks(response: Response, signal: AbortSignal) {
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
      yield { text: decoder.decode(value, { stream: !done }), done }
      if (done) return
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
    reader.releaseLock()
  }
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const parts: string[] = []
  for await (const { text } of responseChunks(response, signal)) parts.push(text)
  return JSON.parse(parts.join(""))
}

async function readCompletion(response: Response, signal: AbortSignal, stream: boolean, output: Completion,
  onText?: (text: string) => void) {
  if (!stream) {
    output.append(await readJson(response, signal), false, onText)
    return
  }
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
      if (event === "[DONE]") return
      output.append(JSON.parse(event), true, onText)
    }
    pending = pending.slice(start)
    if (done && (pending || data.length)) throw new ModelResponseError("模型响应流被截断")
  }
}

export class OpenAICompatibleAdapter implements LLMAdapter, ModelCatalogAdapter {
  constructor(private readonly options: OpenAICompatibleOptions) {}

  async generate(request: ModelRequest, signal: AbortSignal, onTextDelta?: (text: string) => void): Promise<Result<Reply>> {
    if (signal.aborted) return failure("模型请求已取消")
    const model = request?.model?.modelName ?? this.options.modelName
    if (typeof model !== "string" || !model.trim()) return failure("缺少模型名称")
    const stream = this.options.stream ?? Boolean(onTextDelta)
    return this.request("/chat/completions", signal, async (response, active) => {
      const output = new Completion()
      const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
      const useStream = mediaType === "text/event-stream" ||
        (stream && mediaType !== "application/json" && !mediaType?.endsWith("+json"))
      await readCompletion(response, active, useStream, output, onTextDelta)
      return output.finish()
    }, () => JSON.stringify({
      model, stream, messages: request.messages.map(wireMessage),
      temperature: request.model?.temperature, top_p: request.model?.topP,
      [this.options.maxTokensField ?? "max_completion_tokens"]: request.model?.maxTokens,
      tools: request.tools.length ? request.tools.map(tool => ({
        type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema }
      })) : undefined
    }))
  }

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

  private async request<T>(path: "/chat/completions" | "/models", signal: AbortSignal,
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
      const init: RequestInit = makeBody ? { method: "POST", body: makeBody() } :
        { method: "GET", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" }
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
        void response.body?.cancel().catch(() => {})
        return failure("模型服务返回 HTTP " + response.status, response.status)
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
