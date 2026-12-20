import { prepareRequest, validateReply } from "../../kernel/model/features.js"
import { abortedRequest, modelFailure } from "../../kernel/model/errors.js"
import { modelMessage } from "../../kernel/model/adapter.js"
import { z } from "zod"
import { failure, success } from "../../kernel/result.js"
import { isEventStream, ModelResponseError, OpenAITransport, readJson, readSseData, hasProviderError, providerFailure } from "./transport.js"
import type { Result } from "../../interfaces/result.js"
import type { LLMAdapter, Message, ModelConfig, ModelRequest, Reply, ToolCall } from "../../interfaces/model.js"

const nonEmptyString = z.string().min(1)
const phase = z.enum(["commentary", "final_answer"])
const contentPart = z.discriminatedUnion("type", [
  z.object({ type: z.literal("output_text"), text: z.string() }),
  z.object({ type: z.literal("refusal"), refusal: z.string() })
])
const messageItem = z.object({
  type: z.literal("message"), role: z.literal("assistant"), id: nonEmptyString.optional(),
  phase: phase.nullish(), content: z.array(contentPart), status: z.string().optional()
})
const callItem = z.object({
  type: z.literal("function_call"), call_id: nonEmptyString, id: nonEmptyString.optional(),
  name: nonEmptyString, arguments: z.string(), status: z.string().optional()
})
const reasoningItem = z.object({ type: z.literal("reasoning"), id: nonEmptyString, encrypted_content: nonEmptyString.nullish() })
const outputItem = z.discriminatedUnion("type", [messageItem, callItem, reasoningItem])
const envelope = z.object({
  usage: z.object({ input_tokens: z.int().nonnegative(), output_tokens: z.int().nonnegative() }).optional().catch(undefined),
  status: z.string(), output: z.array(z.unknown()).optional(), error: z.unknown().optional(),
  incomplete_details: z.object({ reason: z.string() }).nullish()
})

// Visible text and tool arguments already live in Smith's history. Preserve only the extra
// item boundaries, identifiers and opaque reasoning needed to replay the same tool exchange.
const replayPart = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), length: z.number().int().nonnegative(),
    id: nonEmptyString.optional(), phase: phase.optional() }),
  z.object({ type: z.literal("function_call"), id: nonEmptyString.optional() }),
  z.object({ type: z.literal("reasoning"), id: nonEmptyString, encrypted_content: nonEmptyString })
])
type ReplayPart = z.infer<typeof replayPart>

function functionCall(call: ToolCall, itemId?: string) {
  return { type: "function_call", ...(itemId && { id: itemId }), call_id: call.id,
    name: call.name, arguments: JSON.stringify(call.args) }
}

function wireItems(source: Message, scope: string, usedItemIds: Set<string>): object[] {
  const message = modelMessage(source)
  if (message.role === "tool") return [{ type: "function_call_output",
    call_id: message.callId, output: JSON.stringify(message.result) }]
  if (message.role === "user" && message.images) return [{ role: message.role, content: [
    ...(message.content ? [{ type: "input_text", text: message.content }] : []),
    ...message.images.map(({ url, detail = "auto" }) => ({ type: "input_image", image_url: url, detail }))
  ] }]
  if (message.role !== "assistant") return [{ role: message.role, content: message.content }]
  const calls = message.calls ?? []
  if (message.continuation?.scope !== scope || !calls.length) {
    const text = message.content || !calls.length ? [{ role: "assistant", content: message.content }] : []
    return [...text, ...calls.map(call => functionCall(call))]
  }
  const invalid = () => new ModelResponseError("模型工具续接数据无效")
  const layout = z.array(replayPart).safeParse(message.continuation.data)
  if (!layout.success) throw invalid()
  const items: object[] = []
  let offset = 0
  let nextCall = 0
  for (const part of layout.data) {
    const itemId = part.id && !usedItemIds.has(part.id) ? part.id : undefined
    if (itemId) usedItemIds.add(itemId)
    if (part.type === "reasoning") {
      if (!itemId) throw invalid()
      items.push({ ...part, summary: [] })
    } else if (part.type === "function_call") {
      const call = calls[nextCall++]
      if (!call) throw invalid()
      items.push(functionCall(call, itemId))
    } else {
      const text = message.content.slice(offset, offset + part.length)
      offset += part.length
      items.push(itemId ? { type: "message", role: "assistant", id: itemId, status: "completed",
        phase: part.phase, content: [{ type: "output_text", text, annotations: [] }] }
        : { role: "assistant", content: text, phase: part.phase })
    }
  }
  if (offset !== message.content.length || nextCall !== calls.length) throw invalid()
  return items
}

function messageText(message: z.infer<typeof messageItem>) {
  return message.content.map(part => part.type === "refusal" ? part.refusal : part.text).join("")
}

function readReply(payload: unknown, scope: string, structured: boolean): Result<Reply> {
  if (hasProviderError(payload)) return providerFailure(payload)
  const result = envelope.safeParse(payload)
  if (!result.success) return failure("模型 Responses 响应格式无效")
  const response = result.data
  const usage = response.usage && { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens }
  if (response.status === "failed") return providerFailure(response)
  if (response.status === "incomplete") {
    if (response.incomplete_details?.reason !== "max_output_tokens") return failure("模型回复未正常结束")
    const text = (response.output ?? []).flatMap(item => {
      const message = messageItem.safeParse(item)
      return message.success ? [messageText(message.data)] : []
    }).join("")
    return success({ role: "assistant", content: text, stopReason: "length", ...(usage && { usage }) })
  }
  if (response.status !== "completed" || !response.output) return failure("模型回复未正常结束")

  const layout: ReplayPart[] = []
  const calls: ToolCall[] = []
  const callIds = new Set<string>()
  let content = ""
  let missingReasoning = false
  for (const raw of response.output) {
    const parsed = outputItem.safeParse(raw)
    if (!parsed.success) return failure("模型 Responses 输出项目无效")
    const item = parsed.data
    if (item.type === "reasoning") {
      if (item.encrypted_content) layout.push({ type: "reasoning", id: item.id, encrypted_content: item.encrypted_content })
      else missingReasoning = true
      continue
    }
    if (item.status && item.status !== "completed") return failure("模型输出项目未完成")
    const itemId = item.id ? { id: item.id } : {}
    if (item.type === "message") {
      if (structured && item.content.some(part => part.type === "refusal")) return failure("模型拒绝了结构化输出请求")
      const text = messageText(item)
      layout.push({ type: "message", length: text.length, ...itemId, ...(item.phase && { phase: item.phase }) })
      content += text
    } else {
      if (callIds.has(item.call_id)) return failure("模型工具调用标识重复")
      callIds.add(item.call_id)
      let args: ToolCall["args"]
      try { args = JSON.parse(item.arguments) } catch { return failure("模型工具参数不是合法 JSON") }
      if (!args || typeof args !== "object" || Array.isArray(args)) return failure("模型工具参数必须为对象")
      calls.push({ id: item.call_id, name: item.name, args })
      layout.push({ type: "function_call", ...itemId })
    }
  }
  const reply: Reply = { role: "assistant", content, stopReason: "complete", ...(usage && { usage }) }
  if (calls.length) {
    if (missingReasoning) return failure("模型工具续接缺少加密推理数据")
    reply.calls = calls
    reply.continuation = { scope, data: layout }
  } else if (!content) return failure("模型响应缺少有效消息")
  return success(reply)
}

const eventHeader = z.object({ type: z.string(), delta: z.string().optional(), response: z.unknown().optional() })
async function streamReply(response: Response, signal: AbortSignal, scope: string, structured: boolean, onText?: (text: string) => void) {
  let emitted = ""
  for await (const frame of readSseData(response, signal)) {
    if (frame === "[DONE]") break
    const raw: unknown = JSON.parse(frame)
    if (hasProviderError(raw)) return providerFailure(raw)
    const parsed = eventHeader.safeParse(raw)
    if (!parsed.success) return failure("模型 Responses 流事件无效")
    const event = parsed.data
    if (event.type === "error") return providerFailure({ error: raw })
    if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
      if (event.delta === undefined) return failure("模型文本增量无效")
      emitted += event.delta
      if (event.delta) onText?.(event.delta)
    }
    if (!["response.completed", "response.incomplete", "response.failed"].includes(event.type)) continue
    const terminal = envelope.safeParse(event.response)
    if (!terminal.success || event.type !== "response." + terminal.data.status) return failure("模型结束标记无效")
    // The terminal snapshot contains complete output items, including all parallel call arguments.
    const reply = readReply(terminal.data, scope, structured)
    if (!reply.ok) return reply
    if (reply.data.stopReason === "length" && emitted.startsWith(reply.data.content))
      return success({ ...reply.data, content: emitted })
    if (!reply.data.content.startsWith(emitted)) return failure("模型文本增量与最终回复不一致")
    const remaining = reply.data.content.slice(emitted.length)
    if (remaining) onText?.(remaining)
    return reply
  }
  return failure("模型响应流缺少结束事件")
}

export class OpenAIResponsesAdapter extends OpenAITransport implements LLMAdapter {
  continuationScope(model?: ModelConfig): string {
    let endpoint = ""
    try {
      const url = new URL(this.options.baseUrl)
      endpoint = url.origin + url.pathname.replace(/\/+$/, "")
    } catch { /* Invalid URLs produce a normal request error during generation. */ }
    return JSON.stringify(["openai-responses", endpoint, model?.providerId ?? "", model?.modelId ?? this.options.modelId ?? ""])
  }

  async generate(request: ModelRequest, signal: AbortSignal, onTextDelta?: (text: string) => void): Promise<Result<Reply>> {
    if (signal.aborted) return abortedRequest(signal)
    const model = request?.model?.modelId ?? this.options.modelId
    if (typeof model !== "string" || !model.trim()) return modelFailure("configuration", "缺少模型名称")
    const prepared = prepareRequest(request, this.options.capabilities)
    if (!prepared.ok) return prepared
    const { format } = prepared.data
    const effort = request.model?.reasoningEffort
    const stream = this.options.stream ?? Boolean(onTextDelta)
    if (format) onTextDelta = undefined
    const scope = this.continuationScope(request.model)
    const usedItemIds = new Set<string>()
    const result = await this.request<Reply>("/responses", signal, async (response, active) => {
      if (isEventStream(response, stream)) return streamReply(response, active, scope, !!format, onTextDelta)
      const reply = readReply(await readJson(response, active), scope, !!format)
      if (reply.ok && reply.data.content) onTextDelta?.(reply.data.content)
      return reply
    }, () => JSON.stringify({
      model, stream, store: false, include: ["reasoning.encrypted_content"],
      input: request.messages.flatMap(message => wireItems(message, scope, usedItemIds)),
      reasoning: effort ? { effort } : undefined,
      text: format ? { format: format.type === "json_schema" ? { ...format, strict: true } : format } : undefined,
      temperature: request.model?.temperature, top_p: request.model?.topP, max_output_tokens: request.model?.maxTokens,
      tools: request.tools.length ? request.tools.map(tool => ({
        type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false
      })) : undefined
    }))
    return validateReply(result, prepared.data)
  }
}
